//! Minimal zsync client logic: reads a `.zsync` control file and works out
//! which blocks of the new file already exist in the old one.

use md4::{Digest, Md4};
use std::collections::HashMap;

pub struct Control {
    pub block_size: usize,
    pub length: usize,
    pub sha1: String,
    seq: usize,
    weak_len: usize,
    strong_len: usize,
    /// (weak checksum, truncated MD4) per block of the new file.
    sums: Vec<(u32, Vec<u8>)>,
}

pub fn parse(data: &[u8]) -> Result<Control, String> {
    let split = data.windows(2).position(|w| w == b"\n\n").ok_or("zsync file has no header")?;
    let header = String::from_utf8_lossy(&data[..split]);
    let get = |key: &str| {
        header
            .lines()
            .find_map(|l| l.strip_prefix(key)?.strip_prefix(": "))
            .ok_or_else(|| format!("zsync header lacks {key}"))
    };
    let num = |s: &str| s.trim().parse::<usize>().map_err(|_| "bad number in zsync header".to_string());
    let block_size = num(get("Blocksize")?)?;
    let length = num(get("Length")?)?;
    let sha1 = get("SHA-1")?.trim().to_ascii_lowercase();
    let lens = get("Hash-Lengths")?.split(',').map(num).collect::<Result<Vec<_>, _>>()?;
    let [seq, weak_len, strong_len] = lens[..] else { return Err("bad Hash-Lengths".into()) };
    if !(512..=1 << 20).contains(&block_size)
        || !(1..=1 << 30).contains(&length)
        || !(1..=2).contains(&seq)
        || !(1..=4).contains(&weak_len)
        || !(1..=16).contains(&strong_len)
    {
        return Err("unsupported zsync parameters".into());
    }
    let blocks = (length + block_size - 1) / block_size;
    let body = &data[split + 2..];
    let step = weak_len + strong_len;
    if body.len() < blocks * step {
        return Err("zsync file is truncated".into());
    }
    let sums = body
        .chunks_exact(step)
        .take(blocks)
        .map(|c| {
            let mut w = [0u8; 4];
            w[4 - weak_len..].copy_from_slice(&c[..weak_len]);
            (u32::from_be_bytes(w), c[weak_len..].to_vec())
        })
        .collect();
    Ok(Control { block_size, length, sha1, seq, weak_len, strong_len, sums })
}

/// For every block of the new file: its offset in `old`, if it is there.
/// `old` is padded in place with zeros so the final short block can match.
pub fn find_blocks(c: &Control, old: &mut Vec<u8>) -> Vec<Option<usize>> {
    let bs = c.block_size;
    let mut found = vec![None; c.sums.len()];
    old.resize(old.len() + bs * 3, 0);
    let mask = u32::MAX >> (8 * (4 - c.weak_len));
    let mut table: HashMap<u32, Vec<usize>> = HashMap::new();
    for (i, (weak, _)) in c.sums.iter().enumerate() {
        table.entry(*weak).or_default().push(i);
    }
    let weak_of = |block: &[u8]| {
        let (mut a, mut b) = (0u16, 0u16);
        for &x in block {
            a = a.wrapping_add(x as u16);
            b = b.wrapping_add(a);
        }
        (a, b)
    };
    let key = |a: u16, b: u16| ((a as u32) << 16 | b as u32) & mask;
    let strong = |block: &[u8]| Md4::digest(block)[..c.strong_len].to_vec();

    let roll = |(a, b): (u16, u16), out: u8, inc: u8| {
        let a = a.wrapping_sub(out as u16).wrapping_add(inc as u16);
        let b = b.wrapping_sub((bs as u16).wrapping_mul(out as u16)).wrapping_add(a);
        (a, b)
    };

    let mut p = 0;
    // Weak checksums of the block at `p` and of the one right after it.
    let (mut a, mut b) = weak_of(&old[..bs]);
    let mut after_sum = weak_of(&old[bs..bs * 2]);
    while p + bs * 2 <= old.len() {
        let mut hit = false;
        if let Some(bucket) = table.get_mut(&key(a, b)) {
            let mut md: Option<Vec<u8>> = None;
            let mut next: Option<(u32, Vec<u8>)> = None;
            bucket.retain(|&i| {
                if found[i].is_some() {
                    return false;
                }
                // Cheap rejection first: MD4 is by far the most expensive step.
                if c.seq == 2
                    && i + 1 < c.sums.len()
                    && !(i > 0 && p >= bs && found[i - 1] == Some(p - bs))
                    && key(after_sum.0, after_sum.1) != c.sums[i + 1].0
                {
                    return true;
                }
                if *md.get_or_insert_with(|| strong(&old[p..p + bs])) != c.sums[i].1 {
                    return true;
                }
                // Short checksums: also require a neighbouring block to agree.
                if c.seq == 2 {
                    let prev = i > 0 && p >= bs && found[i - 1] == Some(p - bs);
                    let after = i + 1 < c.sums.len() && p + bs * 2 <= old.len() && {
                        let n = next.get_or_insert_with(|| {
                            let s = &old[p + bs..p + bs * 2];
                            let (a, b) = weak_of(s);
                            (key(a, b), strong(s))
                        });
                        n.0 == c.sums[i + 1].0 && n.1 == c.sums[i + 1].1
                    };
                    if !(prev || after || i + 1 == c.sums.len()) {
                        return true;
                    }
                }
                found[i] = Some(p);
                hit = true;
                false
            });
        }
        if hit && p + bs * 3 <= old.len() {
            p += bs;
            (a, b) = weak_of(&old[p..p + bs]);
            after_sum = weak_of(&old[p + bs..p + bs * 2]);
        } else {
            if p + bs * 2 >= old.len() {
                break;
            }
            (a, b) = roll((a, b), old[p], old[p + bs]);
            after_sum = roll(after_sum, old[p + bs], old[p + bs * 2]);
            p += 1;
        }
    }
    found
}

/// Byte ranges `[start, end)` of the new file that must be downloaded.
/// Ranges separated by small gaps are merged to keep the request count low.
pub fn missing_ranges(c: &Control, found: &[Option<usize>]) -> Vec<(usize, usize)> {
    let mut out: Vec<(usize, usize)> = Vec::new();
    for (i, _) in found.iter().enumerate().filter(|(_, f)| f.is_none()) {
        let start = i * c.block_size;
        let end = (start + c.block_size).min(c.length);
        match out.last_mut() {
            Some(last) if start <= last.1 + 64 * 1024 => last.1 = end,
            _ => out.push((start, end)),
        }
    }
    out
}
