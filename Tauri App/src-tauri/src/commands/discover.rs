use std::path::PathBuf;
use std::error::Error as _;
use std::sync::OnceLock;
use std::time::Duration;
use serde::{Deserialize, Serialize};
use tauri::Emitter;

const MODRINTH_API: &str = "https://api.modrinth.com/v2";
const CURSEFORGE_API: &str = "https://api.curseforge.com/v1";
const USER_AGENT: &str = "ZeroLauncher/1.0 (discover-tab)";

// A single shared client (connection pooling + DNS cache) instead of a new
// one per call. `hickory-dns` (pure-Rust resolver, see Cargo.toml) is used
// instead of the OS resolver: on some Windows setups the async system
// resolver used by hyper's default GaiResolver intermittently fails with
// "failed to lookup address information" (firewall/AV interception, VPN
// split-tunnel DNS, IPv6-only misconfiguration, etc.) even though the OS
// itself can resolve the name fine for other apps.
static FORCE_API_FAILURE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn api_failure_forced() -> bool {
    FORCE_API_FAILURE.load(std::sync::atomic::Ordering::Relaxed)
}

#[tauri::command]
pub fn set_api_failure_test(enabled: bool) {
    FORCE_API_FAILURE.store(enabled, std::sync::atomic::Ordering::Relaxed);
}

#[tauri::command]
pub fn get_api_failure_test() -> bool {
    api_failure_forced()
}

fn broken_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .proxy(reqwest::Proxy::all("http://127.0.0.1:9").expect("static proxy url"))
            .connect_timeout(Duration::from_secs(2))
            .build()
            .expect("test client")
    })
}

fn modrinth_client() -> &'static reqwest::Client {
    if api_failure_forced() {
        return broken_client();
    }
    real_modrinth_client()
}

fn real_modrinth_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(20))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

fn curseforge_client() -> &'static reqwest::Client {
    if api_failure_forced() {
        return broken_client();
    }
    real_curseforge_client()
}

fn real_curseforge_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(25))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

fn download_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

/// Runs a request-building closure against the download client, with the
/// same short connect/timeout retry as `send_with_retry`.
async fn send_download_with_retry(
    build: impl Fn(&reqwest::Client) -> reqwest::RequestBuilder,
) -> Result<reqwest::Response, reqwest::Error> {
    let client = download_client();
    let mut attempt = 0;
    loop {
        match build(client).send().await {
            Ok(resp) => return Ok(resp),
            Err(e) if attempt < 2 && (e.is_connect() || e.is_timeout()) => {
                attempt += 1;
                tokio::time::sleep(Duration::from_millis(400 * attempt as u64)).await;
            }
            Err(e) => return Err(e),
        }
    }
}

async fn send_curseforge_with_retry(
    build: impl Fn(&reqwest::Client) -> reqwest::RequestBuilder,
) -> Result<reqwest::Response, reqwest::Error> {
    let client = curseforge_client();
    let mut attempt = 0;
    loop {
        match build(client).header("x-api-key", crate::config::curseforge_api_key().unwrap_or_default()).send().await {
            Ok(resp) => return Ok(resp),
            Err(e) if attempt < 2 && (e.is_connect() || e.is_timeout()) => {
                attempt += 1;
                tokio::time::sleep(Duration::from_millis(400 * attempt as u64)).await;
            }
            Err(e) => return Err(e),
        }
    }
}

/// Runs a request-building closure with a couple of short retries. DNS
/// lookups/connects are the flakiest part of a request, so this absorbs a
/// transient failure instead of surfacing an error on the first hiccup.
async fn send_with_retry(
    build: impl Fn(&reqwest::Client) -> reqwest::RequestBuilder,
) -> Result<reqwest::Response, reqwest::Error> {
    let client = modrinth_client();
    let mut attempt = 0;
    let mut rate_limit_waits = 0;
    loop {
        let mut req = build(client);
        if let Some(token) = crate::config::modrinth_token() {
            req = req.header("Authorization", token);
        }
        match req.send().await {
            // Rate limited: wait for the window Modrinth reports, then retry.
            Ok(resp) if resp.status().as_u16() == 429 && rate_limit_waits < 2 => {
                rate_limit_waits += 1;
                let secs = resp
                    .headers()
                    .get("x-ratelimit-reset")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(10)
                    .clamp(1, 60);
                tokio::time::sleep(Duration::from_secs(secs)).await;
            }
            Ok(resp) => return Ok(resp),
            Err(e) if attempt < 2 && (e.is_connect() || e.is_timeout()) => {
                attempt += 1;
                tokio::time::sleep(Duration::from_millis(400 * attempt as u64)).await;
            }
            Err(e) => return Err(e),
        }
    }
}

// ── Search ──────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoverHit {
    pub project_id: String,
    pub slug: String,
    pub title: String,
    pub description: String,
    pub author: String,
    pub icon_url: Option<String>,
    pub downloads: u64,
    pub follows: u64,
    pub project_type: String, // "mod" | "resourcepack" | "modpack"
    pub categories: Vec<String>,
    pub display_categories: Vec<String>,
    pub license: Option<String>,
    pub client_side: Option<String>, // "required" | "optional" | "unsupported"
    pub server_side: Option<String>,
    pub date_modified: Option<String>,
    pub latest_version: Option<String>,
    pub versions: Vec<String>,
    #[serde(default)]
    pub gallery: Vec<String>,
    // The single image Modrinth's search index designates as this
    // project's banner/featured image — unlike `gallery` (all images,
    // arbitrary order), this is the one the developer actually chose to
    // represent the project, so it's what card banners should show.
    pub featured_gallery: Option<String>,
    pub color: Option<i64>,
    /// False only for CurseForge mods where the author has disabled distribution.
    /// Always true for Modrinth projects.
    #[serde(default = "default_true")]
    pub allow_distribution: bool,
}

fn default_true() -> bool { true }

#[derive(Debug, Clone, Serialize)]
pub struct DiscoverSearchResult {
    pub hits: Vec<DiscoverHit>,
    pub total_hits: u64,
    pub offset: u64,
    pub limit: u64,
}

#[derive(Deserialize)]
struct RawSearchHit {
    project_id: String,
    slug: String,
    title: String,
    description: String,
    author: String,
    icon_url: Option<String>,
    downloads: u64,
    #[serde(default)]
    follows: u64,
    project_type: String,
    #[serde(default)]
    categories: Vec<String>,
    #[serde(default)]
    display_categories: Vec<String>,
    license: Option<String>,
    client_side: Option<String>,
    server_side: Option<String>,
    date_modified: Option<String>,
    latest_version: Option<String>,
    #[serde(default)]
    versions: Vec<String>,
    #[serde(default)]
    gallery: Vec<String>,
    featured_gallery: Option<String>,
    color: Option<i64>,
}

#[derive(Deserialize)]
struct RawSearchResponse {
    hits: Vec<RawSearchHit>,
    total_hits: u64,
    offset: u64,
    limit: u64,
}

// ── CurseForge Search Response Types ───────────────────────────────────────

#[derive(Deserialize)]
struct CfSearchResponse {
    data: Vec<CfMod>,
    pagination: CfPagination,
}

#[allow(dead_code)]
#[derive(Deserialize)]
struct CfPagination {
    index: u64,
    #[serde(rename = "pageSize")]
    page_size: u64,
    #[serde(rename = "totalCount")]
    total_count: u64,
}

#[derive(Deserialize)]
struct CfMod {
    id: u64,
    name: String,
    slug: String,
    summary: String,
    authors: Vec<CfAuthor>,
    logo: Option<CfLogo>,
    #[serde(rename = "downloadCount")]
    download_count: u64,
    #[serde(rename = "thumbsUpCount", default)]
    thumbs_up_count: u64,
    #[serde(rename = "classId")]
    class_id: Option<u64>,
    categories: Vec<CfCategory>,
    #[serde(rename = "latestFiles", default)]
    latest_files: Vec<CfFile>,
    screenshots: Vec<CfScreenshot>,
    #[serde(rename = "dateModified")]
    date_modified: Option<String>,
    #[serde(rename = "allowModDistribution", default = "default_true")]
    allow_mod_distribution: bool,
}

#[derive(Deserialize)]
struct CfAuthor {
    name: String,
}

#[derive(Deserialize)]
struct CfLogo {
    url: String,
    #[serde(rename = "thumbnailUrl", default)]
    thumbnail_url: Option<String>,
}

#[allow(dead_code)]
#[derive(Deserialize)]
struct CfCategory {
    name: String,
    slug: String,
}

#[derive(Deserialize)]
struct CfFile {
    id: u64,
    #[serde(rename = "displayName")]
    display_name: String,
    #[serde(rename = "fileName")]
    file_name: String,
    #[serde(rename = "downloadUrl")]
    download_url: Option<String>,
    #[serde(rename = "gameVersions", default)]
    game_versions: Vec<String>,
    #[serde(rename = "fileDate", default)]
    file_date: Option<String>,
}

#[derive(Deserialize)]
struct CfScreenshot {
    url: String,
    #[serde(rename = "thumbnailUrl", default)]
    thumbnail_url: Option<String>,
    title: Option<String>,
    description: Option<String>,
}

#[allow(dead_code)]
#[derive(Deserialize)]
struct CfFilesResponse {
    data: Vec<CfFile>,
    pagination: CfPagination,
}

#[derive(Deserialize)]
struct CfSingleModResponse {
    data: CfMod,
}

#[derive(Deserialize)]
struct CfDescriptionResponse {
    data: String,
}

fn cf_mod_to_discover_hit(m: CfMod, default_project_type: &str) -> DiscoverHit {
    let author = m.authors.first().map(|a| a.name.clone()).unwrap_or_default();
    // Search cards only ever show a small icon and a banner behind the text.
    // CurseForge's full-size `url` images are huge (often several MB) and
    // decoding a page worth of them on the UI thread is what made the
    // grid lag, so prefer the `thumbnailUrl` variants here.
    let icon_url = m.logo.map(|l| {
        l.thumbnail_url
            .filter(|t| !t.is_empty())
            .unwrap_or(l.url)
    });
    let cats: Vec<String> = m.categories.iter().map(|c| c.name.clone()).collect();
    let display_cats = cats.clone();
    let featured_gallery = m.screenshots.first().map(|s| {
        s.thumbnail_url
            .clone()
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| s.url.clone())
    });
    // The card never renders the rest of the gallery (the detail view
    // fetches its own), so don't ship every full-size screenshot URL.
    let gallery: Vec<String> = featured_gallery.iter().cloned().collect();

    let project_type = match m.class_id {
        Some(6) => "mod",
        Some(4471) => "modpack",
        Some(12) => "resourcepack",
        Some(6552) => "shader",
        Some(17) => "world",
        _ => default_project_type,
    }.to_string();

    let mut versions = Vec::new();
    let mut latest_version = None;
    if let Some(first_file) = m.latest_files.first() {
        latest_version = Some(first_file.display_name.clone());
        for f in &m.latest_files {
            for gv in &f.game_versions {
                if !versions.contains(gv) {
                    versions.push(gv.clone());
                }
            }
        }
    }

    DiscoverHit {
        project_id: m.id.to_string(),
        slug: m.slug,
        title: m.name,
        description: m.summary,
        author,
        icon_url,
        downloads: m.download_count,
        follows: m.thumbs_up_count,
        project_type,
        categories: cats,
        display_categories: display_cats,
        license: None,
        client_side: None,
        server_side: None,
        date_modified: m.date_modified,
        latest_version,
        versions,
        gallery,
        featured_gallery,
        color: None,
        allow_distribution: m.allow_mod_distribution,
    }
}

/// Search Modrinth or CurseForge for mods, modpacks, resource packs, or shaders.
#[tauri::command]
pub async fn discover_search(
    query: String,
    project_type: String, // "mod" | "resourcepack" | "modpack" | "shader"
    loader: Option<String>,
    game_version: Option<String>,
    categories: Option<Vec<String>>,
    environment: Option<String>, // "client" | "server"
    license: Option<String>,
    open_source_only: Option<bool>,
    page: u32,
    limit: u32,
    platform: Option<String>, // "modrinth" | "curseforge"
) -> Result<DiscoverSearchResult, String> {
    let plat = platform.as_deref().unwrap_or("modrinth");

    if plat == "curseforge" {
        return match tokio::time::timeout(
            Duration::from_secs(30),
            search_curseforge(
                &query,
                &project_type,
                loader.as_deref(),
                game_version.as_deref(),
                page,
                limit,
            ),
        )
        .await
        {
            Ok(r) => r,
            Err(_) => Err("CurseForge search timed out. Check your connection and try again.".to_string()),
        };
    }

    let mut facets: Vec<Vec<String>> = vec![vec![format!("project_type:{}", project_type)]];
    if let Some(l) = loader.filter(|l| !l.is_empty() && l != "any") {
        facets.push(vec![format!("categories:{}", l.to_lowercase())]);
    }
    if let Some(v) = game_version.filter(|v| !v.is_empty()) {
        facets.push(vec![format!("versions:{}", v)]);
    }
    if let Some(cats) = categories.filter(|c| !c.is_empty()) {
        facets.push(
            cats.into_iter()
                .map(|c| format!("categories:{}", c.to_lowercase()))
                .collect(),
        );
    }
    if let Some(env) = environment.filter(|e| !e.is_empty() && e != "any") {
        let side = if env == "client" { "client_side" } else { "server_side" };
        facets.push(vec![format!("{side}:required"), format!("{side}:optional")]);
    }
    if let Some(lic) = license.filter(|l| !l.is_empty()) {
        facets.push(vec![format!("license:{}", lic)]);
    }
    if open_source_only.unwrap_or(false) {
        facets.push(vec!["open_source:true".to_string()]);
    }
    let facets_json = serde_json::to_string(&facets).map_err(|e| e.to_string())?;

    let offset = (page.saturating_sub(1)) as u64 * limit as u64;

    let resp = send_with_retry(|client| {
        client
            .get(format!("{MODRINTH_API}/search"))
            .query(&[
                ("query", query.as_str()),
                ("facets", facets_json.as_str()),
                ("limit", &limit.to_string()),
                ("offset", &offset.to_string()),
                ("index", "relevance"),
            ])
    })
    .await
    .map_err(|e| format!("Failed to reach Modrinth: {e} (source: {:?})", e.source()))?;

    if !resp.status().is_success() {
        return Err(format!("Modrinth search failed: HTTP {}", resp.status()));
    }

    let raw: RawSearchResponse = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse Modrinth response: {e}"))?;

    Ok(DiscoverSearchResult {
        hits: raw
            .hits
            .into_iter()
            .map(|h| DiscoverHit {
                project_id: h.project_id,
                slug: h.slug,
                title: h.title,
                description: h.description,
                author: h.author,
                icon_url: h.icon_url,
                downloads: h.downloads,
                follows: h.follows,
                project_type: h.project_type,
                categories: h.categories,
                display_categories: h.display_categories,
                license: h.license,
                client_side: h.client_side,
                server_side: h.server_side,
                date_modified: h.date_modified,
                latest_version: h.latest_version,
                versions: h.versions,
                gallery: h.gallery,
                featured_gallery: h.featured_gallery,
                color: h.color,
                allow_distribution: true, // Modrinth always allows distribution
            })
            .collect(),
        total_hits: raw.total_hits,
        offset: raw.offset,
        limit: raw.limit,
    })
}

async fn search_curseforge(
    query: &str,
    project_type: &str,
    loader: Option<&str>,
    game_version: Option<&str>,
    page: u32,
    limit: u32,
) -> Result<DiscoverSearchResult, String> {
    let class_id = match project_type {
        "modpack" => 4471,
        "resourcepack" => 12,
        "shader" => 6552,
        "world" => 17,
        _ => 6, // "mod"
    };

    let offset = (page.saturating_sub(1)) as u64 * limit as u64;

    let mut query_params: Vec<(&str, String)> = vec![
        ("gameId", "432".to_string()),
        ("classId", class_id.to_string()),
        ("index", offset.to_string()),
        ("pageSize", limit.to_string()),
    ];

    let trimmed_q = query.trim();
    if !trimmed_q.is_empty() {
        query_params.push(("searchFilter", trimmed_q.to_string()));
    } else {
        // Default sort by Popularity / Downloads when no query is typed
        query_params.push(("sortField", "2".to_string()));
        query_params.push(("sortOrder", "desc".to_string()));
    }

    if let Some(gv) = game_version.filter(|v| !v.is_empty() && *v != "any") {
        query_params.push(("gameVersion", gv.to_string()));
    }

    if let Some(l) = loader.filter(|l| !l.is_empty() && *l != "any") {
        let loader_type = match l.to_lowercase().as_str() {
            "forge" => Some(1),
            "fabric" => Some(4),
            "quilt" => Some(5),
            "neoforge" => Some(6),
            _ => None,
        };
        if let Some(lt) = loader_type {
            query_params.push(("modLoaderType", lt.to_string()));
        }
    }

    let url = format!("{CURSEFORGE_API}/mods/search");
    let resp = send_curseforge_with_retry(|client| {
        client.get(&url).query(&query_params)
    })
    .await
    .map_err(|e| format!("Failed to reach CurseForge: {e} (source: {:?})", e.source()))?;

    if !resp.status().is_success() {
        return Err(format!("CurseForge search failed: HTTP {}", resp.status()));
    }

    let raw: CfSearchResponse = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse CurseForge response: {e}"))?;

    let hits: Vec<DiscoverHit> = raw
        .data
        .into_iter()
        .map(|m| cf_mod_to_discover_hit(m, project_type))
        .collect();

    Ok(DiscoverSearchResult {
        hits,
        total_hits: raw.pagination.total_count,
        offset,
        limit: limit as u64,
    })
}

// ── API status ──────────────────────────────────────────────────────────────

/// Simple health report for one search provider.
#[derive(Debug, Clone, Serialize)]
pub struct ApiServiceStatus {
    /// "modrinth" | "curseforge"
    pub id: String,
    pub name: String,
    /// "online" | "limited" | "no_key" | "invalid_key" | "down"
    pub state: String,
    /// Short human-readable explanation, e.g. "HTTP 503" or "Timed out".
    pub detail: String,
    pub http_status: Option<u16>,
    pub latency_ms: Option<u64>,
}

fn classify_status(code: u16) -> (&'static str, String) {
    match code {
        200..=299 => ("online", "Operational".to_string()),
        401 | 403 => ("invalid_key", format!("HTTP {code} - API key rejected")),
        429 => ("limited", "HTTP 429 - rate limited, try again shortly".to_string()),
        500..=599 => ("down", format!("HTTP {code} - server error")),
        _ => ("down", format!("HTTP {code}")),
    }
}

fn describe_net_error(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "Timed out".to_string()
    } else if e.is_connect() {
        "Could not connect (check your internet / DNS / firewall)".to_string()
    } else {
        format!("Request failed: {e}")
    }
}

async fn ping_modrinth() -> ApiServiceStatus {
    let started = std::time::Instant::now();
    let mut req = real_modrinth_client()
        .get("https://api.modrinth.com/")
        .timeout(Duration::from_secs(8));
    if let Some(token) = crate::config::modrinth_token() {
        req = req.header("Authorization", token);
    }
    let (state, detail, http_status) = match req.send().await {
        Ok(resp) => {
            let code = resp.status().as_u16();
            let (s, d) = classify_status(code);
            (s, d, Some(code))
        }
        Err(e) => ("down", describe_net_error(&e), None),
    };
    ApiServiceStatus {
        id: "modrinth".into(),
        name: "Modrinth".into(),
        state: state.into(),
        detail,
        http_status,
        latency_ms: Some(started.elapsed().as_millis() as u64),
    }
}

async fn ping_curseforge() -> ApiServiceStatus {
    let key = crate::config::curseforge_api_key().unwrap_or_default();
    if key.trim().is_empty() {
        return ApiServiceStatus {
            id: "curseforge".into(),
            name: "CurseForge".into(),
            state: "no_key".into(),
            detail: "No CurseForge API key configured".into(),
            http_status: None,
            latency_ms: None,
        };
    }
    let started = std::time::Instant::now();
    let res = real_curseforge_client()
        .get(format!("{CURSEFORGE_API}/games/432"))
        .header("x-api-key", key)
        .timeout(Duration::from_secs(8))
        .send()
        .await;
    let (state, detail, http_status) = match res {
        Ok(resp) => {
            let code = resp.status().as_u16();
            let (s, d) = classify_status(code);
            (s, d, Some(code))
        }
        Err(e) => ("down", describe_net_error(&e), None),
    };
    ApiServiceStatus {
        id: "curseforge".into(),
        name: "CurseForge".into(),
        state: state.into(),
        detail,
        http_status,
        latency_ms: Some(started.elapsed().as_millis() as u64),
    }
}

/// Pings the Modrinth and CurseForge APIs (in parallel) and reports a simple
/// status for each. Shown in the Discover tab when a search fails.
#[tauri::command]
pub async fn discover_api_status() -> Vec<ApiServiceStatus> {
    let (m, c) = tokio::join!(ping_modrinth(), ping_curseforge());
    vec![m, c]
}

// ── Versions ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoverFile {
    pub url: String,
    pub filename: String,
    pub primary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoverVersion {
    pub id: String,
    pub version_number: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub changelog: Option<String>,
    #[serde(default)]
    pub date_published: Option<String>,
    pub game_versions: Vec<String>,
    pub loaders: Vec<String>,
    pub files: Vec<DiscoverFile>,
    #[serde(default)]
    pub dependencies: Vec<DiscoverDependency>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoverDependency {
    pub project_id: Option<String>,
    pub version_id: Option<String>,
    pub dependency_type: String, // "required" | "optional" | "incompatible" | "embedded"
}

#[derive(Deserialize)]
struct RawFile {
    url: String,
    filename: String,
    primary: bool,
}

#[derive(Deserialize)]
struct RawDependency {
    project_id: Option<String>,
    version_id: Option<String>,
    dependency_type: String,
}

#[derive(Deserialize)]
struct RawVersion {
    id: String,
    version_number: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    changelog: Option<String>,
    #[serde(default)]
    date_published: Option<String>,
    game_versions: Vec<String>,
    loaders: Vec<String>,
    files: Vec<RawFile>,
    #[serde(default)]
    dependencies: Vec<RawDependency>,
}

/// Upper bound on how many versions one `discover_get_versions` call returns.
/// Modrinth answers newest-first, and some projects have thousands of
/// versions (one in the freeze reports had 3733). Shipping all of them over
/// IPC and JSON-parsing them on the webview's main thread froze the UI for
/// several seconds, so only the newest ones are sent.
const MAX_DISCOVER_VERSIONS: usize = 100;
/// Only this many (newest) versions keep their changelog text. The project
/// modal only ever renders 25 entries, and changelogs are by far the
/// largest part of each version.
const MAX_CHANGELOG_VERSIONS: usize = 25;

/// List downloadable versions of a project, optionally narrowed to a loader
/// and Minecraft version (used to populate the version picker on a Discover
/// card before download).
#[tauri::command]
pub async fn discover_get_versions(
    project_id: String,
    loader: Option<String>,
    game_version: Option<String>,
) -> Result<Vec<DiscoverVersion>, String> {
    if let Ok(mod_id) = project_id.trim().parse::<u64>() {
        return get_curseforge_versions(mod_id, loader.as_deref(), game_version.as_deref()).await;
    }

    let url = format!("{MODRINTH_API}/project/{project_id}/version");
    let mut query: Vec<(&str, String)> = Vec::new();
    if let Some(l) = loader.filter(|l| !l.is_empty() && l != "any") {
        query.push(("loaders", format!("[\"{}\"]", l.to_lowercase())));
    }
    if let Some(v) = game_version.filter(|v| !v.is_empty()) {
        query.push(("game_versions", format!("[\"{v}\"]")));
    }

    let resp = send_with_retry(|client| {
        let mut req = client.get(&url);
        if !query.is_empty() {
            req = req.query(&query);
        }
        req
    })
    .await
    .map_err(|e| format!("Failed to reach Modrinth: {e} (source: {:?})", e.source()))?;

    if !resp.status().is_success() {
        return Err(format!("Failed to fetch versions: HTTP {}", resp.status()));
    }

    let raw: Vec<RawVersion> = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse version list: {e}"))?;

    Ok(raw
        .into_iter()
        .take(MAX_DISCOVER_VERSIONS)
        .enumerate()
        .map(|(i, v)| DiscoverVersion {
            id: v.id,
            version_number: v.version_number,
            name: v.name,
            changelog: if i < MAX_CHANGELOG_VERSIONS { v.changelog } else { None },
            date_published: v.date_published,
            game_versions: v.game_versions,
            loaders: v.loaders,
            files: v
                .files
                .into_iter()
                .map(|f| DiscoverFile {
                    url: f.url,
                    filename: f.filename,
                    primary: f.primary,
                })
                .collect(),
            dependencies: v
                .dependencies
                .into_iter()
                .map(|d| DiscoverDependency {
                    project_id: d.project_id,
                    version_id: d.version_id,
                    dependency_type: d.dependency_type,
                })
                .collect(),
        })
        .collect())
}

async fn get_curseforge_versions(
    mod_id: u64,
    loader: Option<&str>,
    game_version: Option<&str>,
) -> Result<Vec<DiscoverVersion>, String> {
    let url = format!("{CURSEFORGE_API}/mods/{mod_id}/files");
    let mut query: Vec<(&str, String)> = vec![
        ("pageSize", "50".to_string()),
    ];

    if let Some(gv) = game_version.filter(|v| !v.is_empty() && *v != "any") {
        query.push(("gameVersion", gv.to_string()));
    }

    if let Some(l) = loader.filter(|l| !l.is_empty() && *l != "any") {
        let loader_type = match l.to_lowercase().as_str() {
            "forge" => Some(1),
            "fabric" => Some(4),
            "quilt" => Some(5),
            "neoforge" => Some(6),
            _ => None,
        };
        if let Some(lt) = loader_type {
            query.push(("modLoaderType", lt.to_string()));
        }
    }

    let resp = send_curseforge_with_retry(|client| {
        client.get(&url).query(&query)
    })
    .await
    .map_err(|e| format!("Failed to reach CurseForge files: {e} (source: {:?})", e.source()))?;

    if !resp.status().is_success() {
        return Err(format!("CurseForge files request failed: HTTP {}", resp.status()));
    }

    let raw: CfFilesResponse = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse CurseForge files response: {e}"))?;

    let versions: Vec<DiscoverVersion> = raw
        .data
        .into_iter()
        .map(|f| {
            let direct_url = f.download_url.unwrap_or_else(|| {
                format!(
                    "https://edge.forgecdn.net/files/{}/{}/{}",
                    f.id / 1000,
                    f.id % 1000,
                    urlencoding_file_name(&f.file_name)
                )
            });

            let mut loaders = Vec::new();
            let mut gvs = Vec::new();

            for g in &f.game_versions {
                let gl = g.to_lowercase();
                if gl == "forge" || gl == "fabric" || gl == "neoforge" || gl == "quilt" {
                    if !loaders.contains(&gl) {
                        loaders.push(gl);
                    }
                } else if g.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false) {
                    if !gvs.contains(g) {
                        gvs.push(g.clone());
                    }
                }
            }

            DiscoverVersion {
                id: f.id.to_string(),
                version_number: f.display_name.clone(),
                name: Some(f.display_name),
                changelog: None,
                date_published: f.file_date,
                game_versions: gvs,
                loaders,
                files: vec![DiscoverFile {
                    url: direct_url,
                    filename: f.file_name,
                    primary: true,
                }],
                dependencies: Vec::new(),
            }
        })
        .collect();

    Ok(versions)
}

fn urlencoding_file_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for b in name.bytes() {
        match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            b' ' => out.push_str("%20"),
            _ => {
                use std::fmt::Write as _;
                let _ = write!(out, "%{:02X}", b);
            }
        }
    }
    out
}


/// Resolve the best download URL + filename for a Modrinth project, filtered
/// by loader/game version when given. Used by the Presets tab to install a
/// preset's mods without going through the Discover UI. Prefers the primary
/// file of the newest matching version; returns `Ok(None)` if nothing
/// compatible was found (not an error — the caller treats this as "skip").
pub(crate) async fn modrinth_get_download_url(
    project_id: &str,
    loader: Option<&str>,
    game_version: Option<&str>,
) -> Result<Option<(String, String)>, String> {
    let url = format!("{MODRINTH_API}/project/{project_id}/version");
    let mut query: Vec<(&str, String)> = Vec::new();
    if let Some(l) = loader.filter(|l| !l.is_empty()) {
        query.push(("loaders", format!("[\"{}\"]", l.to_lowercase())));
    }
    if let Some(v) = game_version.filter(|v| !v.is_empty()) {
        query.push(("game_versions", format!("[\"{v}\"]")));
    }

    let resp = send_with_retry(|client| {
        let mut req = client.get(&url);
        if !query.is_empty() {
            req = req.query(&query);
        }
        req
    })
    .await
    .map_err(|e| format!("Failed to reach Modrinth: {e}"))?;

    // Only a missing project means "not found". Anything else (rate limit,
    // server error, bad token) is reported as what it is.
    if resp.status().as_u16() == 404 {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(format!("Modrinth returned HTTP {}", resp.status()));
    }

    let raw: Vec<RawVersion> = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse version list: {e}"))?;

    for v in raw {
        if let Some(f) = v.files.iter().find(|f| f.primary).or_else(|| v.files.first()) {
            return Ok(Some((f.url.clone(), f.filename.clone())));
        }
    }
    Ok(None)
}

// ── Full project detail (for the Discover "project page" modal) ────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoverGalleryImage {
    pub url: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub featured: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoverProjectDetails {
    pub project_id: String,
    pub slug: String,
    pub title: String,
    pub description: String,
    pub body: String,
    pub author: String,
    pub icon_url: Option<String>,
    pub downloads: u64,
    pub follows: u64,
    pub project_type: String,
    pub categories: Vec<String>,
    pub license: Option<String>,
    pub license_url: Option<String>,
    pub client_side: Option<String>,
    pub server_side: Option<String>,
    pub date_created: Option<String>,
    pub date_modified: Option<String>,
    pub color: Option<i64>,
    pub gallery: Vec<DiscoverGalleryImage>,
    pub source_url: Option<String>,
    pub issues_url: Option<String>,
    pub wiki_url: Option<String>,
    pub discord_url: Option<String>,
    pub donation_urls: Vec<String>,
}

/// One-shot fetch of everything the Discover "project page" modal needs:
/// full description body, gallery (with captions), and project links. Kept
/// as a single lightweight request — the caller fetches the version list
/// separately (already cached/used by the card's version picker) only if
/// the user opens the Versions tab of the modal.
#[tauri::command]
pub async fn discover_get_project_details(project_id: String) -> Result<DiscoverProjectDetails, String> {
    if let Ok(mod_id) = project_id.trim().parse::<u64>() {
        return get_curseforge_project_details(mod_id).await;
    }

    let url = format!("{MODRINTH_API}/project/{project_id}");
    let resp = send_with_retry(|client| client.get(&url))
        .await
        .map_err(|e| format!("Failed to reach Modrinth: {e} (source: {:?})", e.source()))?;

    if !resp.status().is_success() {
        return Err(format!("Failed to fetch project: HTTP {}", resp.status()));
    }

    #[derive(Deserialize)]
    struct RawGalleryImage {
        url: String,
        title: Option<String>,
        description: Option<String>,
        #[serde(default)]
        featured: bool,
    }
    #[derive(Deserialize)]
    struct RawLicense {
        id: Option<String>,
        url: Option<String>,
    }
    #[derive(Deserialize)]
    struct RawDetails {
        id: String,
        slug: String,
        title: String,
        description: String,
        #[serde(default)]
        body: String,
        team: Option<String>,
        icon_url: Option<String>,
        downloads: Option<u64>,
        followers: Option<u64>,
        project_type: String,
        #[serde(default)]
        categories: Vec<String>,
        license: Option<RawLicense>,
        client_side: Option<String>,
        server_side: Option<String>,
        published: Option<String>,
        updated: Option<String>,
        color: Option<i64>,
        #[serde(default)]
        gallery: Vec<RawGalleryImage>,
        source_url: Option<String>,
        issues_url: Option<String>,
        wiki_url: Option<String>,
        discord_url: Option<String>,
        #[serde(default)]
        donation_urls: Vec<serde_json::Value>,
    }

    let raw: RawDetails = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse project: {e}"))?;

    let donation_urls = raw
        .donation_urls
        .into_iter()
        .filter_map(|v| v.get("url").and_then(|u| u.as_str()).map(|s| s.to_string()))
        .collect();

    Ok(DiscoverProjectDetails {
        project_id: raw.id,
        slug: raw.slug,
        title: raw.title,
        description: raw.description,
        body: raw.body,
        author: raw.team.unwrap_or_default(),
        icon_url: raw.icon_url,
        downloads: raw.downloads.unwrap_or(0),
        follows: raw.followers.unwrap_or(0),
        project_type: raw.project_type,
        categories: raw.categories,
        license: raw.license.as_ref().and_then(|l| l.id.clone()),
        license_url: raw.license.and_then(|l| l.url),
        client_side: raw.client_side,
        server_side: raw.server_side,
        date_created: raw.published,
        date_modified: raw.updated,
        color: raw.color,
        gallery: raw
            .gallery
            .into_iter()
            .map(|g| DiscoverGalleryImage {
                url: g.url,
                title: g.title,
                description: g.description,
                featured: g.featured,
            })
            .collect(),
        source_url: raw.source_url,
        issues_url: raw.issues_url,
        wiki_url: raw.wiki_url,
        discord_url: raw.discord_url,
        donation_urls,
    })
}

/// Fetch a single Modrinth project's basic info by id/slug — used to resolve
/// a dependency's project_id into a name/title so it can be searched for
/// and matched against already-installed mods.
#[tauri::command]
pub async fn discover_get_project(project_id: String) -> Result<DiscoverHit, String> {
    if let Ok(mod_id) = project_id.trim().parse::<u64>() {
        return get_curseforge_project(mod_id).await;
    }

    let url = format!("{MODRINTH_API}/project/{project_id}");
    let resp = send_with_retry(|client| client.get(&url))
        .await
        .map_err(|e| format!("Failed to reach Modrinth: {e} (source: {:?})", e.source()))?;

    if !resp.status().is_success() {
        return Err(format!("Failed to fetch project: HTTP {}", resp.status()));
    }

    #[derive(Deserialize)]
    struct RawProject {
        id: String,
        slug: String,
        title: String,
        description: String,
        team: Option<String>,
        icon_url: Option<String>,
        downloads: Option<u64>,
        followers: Option<u64>,
        project_type: String,
        #[serde(default)]
        categories: Vec<String>,
        license: Option<RawProjectLicense>,
        client_side: Option<String>,
        server_side: Option<String>,
        #[serde(default)]
        versions: Vec<String>,
    }
    #[derive(Deserialize)]
    struct RawProjectLicense {
        id: String,
    }

    let raw: RawProject = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse project: {e}"))?;

    Ok(DiscoverHit {
        project_id: raw.id,
        slug: raw.slug,
        title: raw.title,
        description: raw.description,
        author: raw.team.unwrap_or_default(),
        icon_url: raw.icon_url,
        downloads: raw.downloads.unwrap_or(0),
        follows: raw.followers.unwrap_or(0),
        project_type: raw.project_type,
        categories: raw.categories.clone(),
        display_categories: Vec::new(),
        license: raw.license.map(|l| l.id),
        client_side: raw.client_side,
        server_side: raw.server_side,
        date_modified: None,
        latest_version: None,
        versions: raw.versions,
        gallery: Vec::new(),
        featured_gallery: None,
        color: None,
        allow_distribution: true, // Modrinth always allows distribution
    })
}

async fn get_curseforge_project(mod_id: u64) -> Result<DiscoverHit, String> {
    let url = format!("{CURSEFORGE_API}/mods/{mod_id}");
    let resp = send_curseforge_with_retry(|client| client.get(&url))
        .await
        .map_err(|e| format!("Failed to reach CurseForge: {e} (source: {:?})", e.source()))?;

    if !resp.status().is_success() {
        return Err(format!("Failed to fetch CurseForge mod: HTTP {}", resp.status()));
    }

    let raw: CfSingleModResponse = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse CurseForge mod: {e}"))?;

    Ok(cf_mod_to_discover_hit(raw.data, "mod"))
}

async fn get_curseforge_project_details(mod_id: u64) -> Result<DiscoverProjectDetails, String> {
    let mod_url = format!("{CURSEFORGE_API}/mods/{mod_id}");
    let desc_url = format!("{CURSEFORGE_API}/mods/{mod_id}/description");

    let (mod_resp, desc_resp) = tokio::join!(
        send_curseforge_with_retry(|client| client.get(&mod_url)),
        send_curseforge_with_retry(|client| client.get(&desc_url)),
    );

    let mod_resp = mod_resp.map_err(|e| format!("Failed to reach CurseForge: {e}"))?;
    if !mod_resp.status().is_success() {
        return Err(format!("Failed to fetch CurseForge project: HTTP {}", mod_resp.status()));
    }

    let raw_mod: CfSingleModResponse = mod_resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse CurseForge project: {e}"))?;

    let m = raw_mod.data;

    let body = match desc_resp {
        Ok(r) if r.status().is_success() => {
            if let Ok(d) = r.json::<CfDescriptionResponse>().await {
                d.data
            } else {
                m.summary.clone()
            }
        }
        _ => m.summary.clone(),
    };

    let author = m.authors.first().map(|a| a.name.clone()).unwrap_or_default();
    let icon_url = m.logo.map(|l| l.url);
    let cats: Vec<String> = m.categories.iter().map(|c| c.name.clone()).collect();
    let gallery = m.screenshots.into_iter().enumerate().map(|(idx, s)| DiscoverGalleryImage {
        url: s.url,
        title: s.title,
        description: s.description,
        featured: idx == 0,
    }).collect();

    let project_type = match m.class_id {
        Some(6) => "mod",
        Some(4471) => "modpack",
        Some(12) => "resourcepack",
        Some(6552) => "shader",
        Some(17) => "world",
        _ => "mod",
    }.to_string();

    Ok(DiscoverProjectDetails {
        project_id: m.id.to_string(),
        slug: m.slug,
        title: m.name,
        description: m.summary,
        body,
        author,
        icon_url,
        downloads: m.download_count,
        follows: m.thumbs_up_count,
        project_type,
        categories: cats,
        license: None,
        license_url: None,
        client_side: None,
        server_side: None,
        date_created: None,
        date_modified: m.date_modified,
        color: None,
        gallery,
        source_url: None,
        issues_url: None,
        wiki_url: None,
        discord_url: None,
        donation_urls: Vec::new(),
    })
}

// ── Mod identification by file hash ─────────────────────────────────────────
// Same method as the Java client's ModUpdateService.identifyMods: identify an
// installed mod jar on Modrinth by the exact SHA-1 hash of its bytes (via the
// `/version_files` batch endpoint) instead of a fuzzy text search on its
// display name. Hash lookups are exact, so a mod like "Cloth Config API" —
// whose name-based search could miss or mismatch — now resolves reliably.

#[derive(Debug, Clone, Serialize)]
pub struct ModHashLookup {
    pub project_id: Option<String>,
    pub version_number: Option<String>,
}

#[derive(Deserialize)]
struct RawVersionFileEntry {
    project_id: Option<String>,
    version_number: Option<String>,
}

/// Batch-identifies mod jars by SHA-1 hash. Returns a map of hash -> lookup
/// result for every hash Modrinth recognized; hashes with no match are simply
/// absent from the returned map (a genuine "not on Modrinth" miss).
#[tauri::command]
pub async fn identify_mods_by_hash(
    hashes: Vec<String>,
) -> Result<std::collections::HashMap<String, ModHashLookup>, String> {
    if hashes.is_empty() {
        return Ok(std::collections::HashMap::new());
    }

    let body = serde_json::json!({
        "hashes": hashes,
        "algorithm": "sha1",
    });

    let resp = send_with_retry(|client| {
        client
            .post(format!("{MODRINTH_API}/version_files"))
            .json(&body)
    })
    .await
    .map_err(|e| format!("Failed to reach Modrinth: {e} (source: {:?})", e.source()))?;

    if !resp.status().is_success() {
        return Err(format!("Modrinth version_files lookup failed: HTTP {}", resp.status()));
    }

    let raw: std::collections::HashMap<String, RawVersionFileEntry> = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse version_files response: {e}"))?;

    Ok(raw
        .into_iter()
        .map(|(hash, v)| {
            (
                hash,
                ModHashLookup {
                    project_id: v.project_id,
                    version_number: v.version_number,
                },
            )
        })
        .collect())
}

#[derive(Debug, Clone, Serialize)]
pub struct DiscoverProjectSummary {
    pub id: String,
    pub title: String,
    pub icon_url: Option<String>,
    pub description: String,
}

#[derive(Deserialize)]
struct RawProjectSummary {
    id: String,
    title: String,
    icon_url: Option<String>,
    description: String,
}

/// Batch-fetches title/icon/description for a set of Modrinth project IDs —
/// same purpose as the Java client's fetchProjectNames (GET /projects?ids=).
/// Used to resolve mod icons after identify_mods_by_hash returns project IDs.
#[tauri::command]
pub async fn discover_get_projects_batch(
    ids: Vec<String>,
) -> Result<Vec<DiscoverProjectSummary>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }

    let ids_json = serde_json::to_string(&ids).map_err(|e| e.to_string())?;

    let resp = send_with_retry(|client| {
        client
            .get(format!("{MODRINTH_API}/projects"))
            .query(&[("ids", ids_json.as_str())])
    })
    .await
    .map_err(|e| format!("Failed to reach Modrinth: {e} (source: {:?})", e.source()))?;

    if !resp.status().is_success() {
        return Err(format!("Modrinth projects lookup failed: HTTP {}", resp.status()));
    }

    let raw: Vec<RawProjectSummary> = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse projects response: {e}"))?;

    Ok(raw
        .into_iter()
        .map(|p| DiscoverProjectSummary {
            id: p.id,
            title: p.title,
            icon_url: p.icon_url,
            description: p.description,
        })
        .collect())
}

// ── Download ────────────────────────────────────────────────────────────────

// Emitted to the frontend while `discover_download` is streaming a file to
// disk, so its downloads-menu card can show real percent/speed/downloaded
// instead of sitting on the indeterminate sweep the whole time. Every
// generic download (mod update, dependency install, Fix Mods, preset
// apply, import mods, a plain Discover download) routes through this same
// function, so wiring the event in here covers all of them at once instead
// of needing a bespoke progress channel per feature.
#[derive(Clone, Serialize)]
pub struct GenericDownloadProgress {
    id: String,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    speed_bps: f64,
    file_name: String,
}

impl GenericDownloadProgress {
    pub fn new(
        id: String,
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
        speed_bps: f64,
        file_name: String,
    ) -> Self {
        Self { id, downloaded_bytes, total_bytes, speed_bps, file_name }
    }
}

/// Downloads a chosen file into the given instance's directory: mods (.jar)
/// go into `mods/`, resource packs (.zip) go into `resourcepacks/`.
///
/// `download_id`, when provided, is the frontend-assigned id for this
/// download's card in the downloads menu. It's checked between chunks so
/// the transfer can be aborted mid-flight if the user hits Cancel — and is
/// checked once up front too, so a download that reuses an id already
/// marked cancelled (e.g. the next item in a batch after the user
/// cancelled) aborts immediately instead of starting.
#[tauri::command]
pub async fn discover_download(
    app: tauri::AppHandle,
    directory: String,
    project_type: String,
    file_url: String,
    file_name: String,
    download_id: Option<String>,
    state: tauri::State<'_, crate::state::AppState>,
) -> Result<String, String> {
    use std::io::Write;
    use std::time::Instant;

    let base_dir = PathBuf::from(&directory);
    let target_dir = if project_type == "resourcepack" {
        base_dir.join("resourcepacks")
    } else if project_type == "shader" {
        base_dir.join("shaderpacks")
    } else if project_type == "world" {
        base_dir.join("saves")
    } else {
        base_dir.join("mods")
    };

    std::fs::create_dir_all(&target_dir)
        .map_err(|e| format!("Failed to create target directory: {e}"))?;

    let cancel_flag = download_id
        .as_ref()
        .map(|id| state.generic_cancel_flag(id));

    let is_cancelled = || {
        cancel_flag
            .as_ref()
            .map(|f| f.load(std::sync::atomic::Ordering::Relaxed))
            .unwrap_or(false)
    };

    let cleanup = |state: &crate::state::AppState| {
        if let Some(id) = &download_id {
            state.finish_generic_download(id);
        }
    };

    if is_cancelled() {
        cleanup(&state);
        return Err("Download cancelled".to_string());
    }

    let mut resp = send_download_with_retry(|client| client.get(&file_url))
        .await
        .map_err(|e| {
            cleanup(&state);
            format!("Download failed: {e}")
        })?;

    if !resp.status().is_success() {
        let status = resp.status();
        cleanup(&state);
        return Err(format!("Download failed: HTTP {}", status));
    }

    let expected_len = resp.content_length();

    let dest = target_dir.join(&file_name);
    let mut file = std::fs::File::create(&dest).map_err(|e| {
        cleanup(&state);
        format!("Failed to create file: {e}")
    })?;

    // Any failure past this point (cancel, read error, write error, or a
    // short body) must remove whatever partial bytes already made it to
    // disk — otherwise a corrupt/truncated jar is left sitting in `mods/`
    // and the loader chokes on it (e.g. "zip END header not found") next
    // launch, long after this download's own error was forgotten.
    let fail = |state: &crate::state::AppState, dest: &PathBuf, msg: String| {
        let _ = std::fs::remove_file(dest);
        cleanup(state);
        msg
    };

    // Progress is emitted at most every ~120ms (never on every chunk —
    // chunks can arrive many times a millisecond on a fast connection,
    // and re-rendering the card that often would just burn CPU on
    // WebKitGTK's software-ish compositor for no visible benefit) and
    // speed is a simple bytes-since-last-tick average rather than a
    // whole-transfer average, so it actually reflects the current rate
    // instead of slowly drifting after a slow start.
    let start = Instant::now();
    let mut last_emit = start;
    let mut bytes_since_emit: u64 = 0;
    let emit_every = Duration::from_millis(120);

    let mut received: u64 = 0;
    loop {
        if is_cancelled() {
            drop(file);
            return Err(fail(&state, &dest, "Download cancelled".to_string()));
        }
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                received += chunk.len() as u64;
                bytes_since_emit += chunk.len() as u64;
                if let Err(e) = file.write_all(&chunk) {
                    drop(file);
                    return Err(fail(&state, &dest, format!("Failed to save file: {e}")));
                }
                if let Some(id) = &download_id {
                    let now = Instant::now();
                    let elapsed = now.duration_since(last_emit);
                    if elapsed >= emit_every {
                        let speed_bps = bytes_since_emit as f64 / elapsed.as_secs_f64().max(0.001);
                        let _ = app.emit(
                            "generic-download-progress",
                            GenericDownloadProgress {
                                id: id.clone(),
                                downloaded_bytes: received,
                                total_bytes: expected_len,
                                speed_bps,
                                file_name: file_name.clone(),
                            },
                        );
                        last_emit = now;
                        bytes_since_emit = 0;
                    }
                }
            }
            Ok(None) => break,
            Err(e) => {
                drop(file);
                return Err(fail(&state, &dest, format!("Failed to read download: {e}")));
            }
        }
    }
    drop(file);

    // Final tick so the card lands on the true 100%/full byte count
    // instead of whatever the last throttled sample happened to be.
    if let Some(id) = &download_id {
        let elapsed = start.elapsed().as_secs_f64().max(0.001);
        let _ = app.emit(
            "generic-download-progress",
            GenericDownloadProgress {
                id: id.clone(),
                downloaded_bytes: received,
                total_bytes: expected_len,
                speed_bps: received as f64 / elapsed,
                file_name: file_name.clone(),
            },
        );
    }

    // The server told us how big the file should be up front — if we wrote
    // fewer bytes than that, the connection dropped/was cut short without
    // reqwest surfacing it as an `Err` above. Treat it the same as any other
    // failed download rather than leaving the short file behind.
    if let Some(expected) = expected_len {
        if received != expected {
            return Err(fail(
                &state,
                &dest,
                format!(
                    "Download incomplete: got {received} of {expected} bytes for {file_name}"
                ),
            ));
        }
    }

    cleanup(&state);

    if project_type == "world" {
        // If downloaded file is a world archive, extract it directly into saves/
        let world_results = crate::commands::mods::install_world_files(
            state,
            vec![dest.to_string_lossy().to_string()],
            Some(directory),
        )
        .await
        .map_err(|e| format!("Failed to extract world archive: {e}"))?;

        // Remove the temporary downloaded archive
        let _ = std::fs::remove_file(&dest);

        if let Some(first) = world_results.into_iter().next() {
            if !first.success {
                return Err(first.reason.unwrap_or_else(|| "Failed to install world".to_string()));
            }
            if let Some(info) = first.world_info {
                return Ok(info.folder_name);
            }
        }
    }

    Ok(dest.to_string_lossy().to_string())
}

/// Downloads a Discover file (used for modpacks) to a scratch location on
/// disk instead of straight into an instance's `mods`/`resourcepacks`
/// folder, and hands back the local path. A modpack isn't "installed" by
/// dropping a file somewhere — it's fed to `preview_modpack`/`import_modpack`
/// exactly like a drag-and-dropped `.mrpack`/`.zip` — so this is the
/// Discover-side counterpart of the file picker the Modpack Extractor
/// normally reads from.
///
/// `download_id`, when provided, is the frontend-assigned id for this
/// download's card in the downloads menu -- checked before the transfer and
/// between chunks (mirroring `discover_download`) so a Cancel click actually
/// aborts the transfer instead of letting it keep running in the background.
/// Without this, `discoverModpackInstallRunning` on the frontend stayed true
/// until the ignored download eventually finished on its own, which is why
/// a second modpack install right after cancelling reported "another
/// modpack install is already in progress".
#[tauri::command]
pub async fn discover_download_to_temp(
    file_url: String,
    file_name: String,
    download_id: Option<String>,
    state: tauri::State<'_, crate::state::AppState>,
) -> Result<String, String> {
    let temp_dir = state.data_dir.join("cache").join("discover_modpacks");
    std::fs::create_dir_all(&temp_dir)
        .map_err(|e| format!("Failed to create temp directory: {e}"))?;

    let cancel_flag = download_id
        .as_ref()
        .map(|id| state.generic_cancel_flag(id));

    let is_cancelled = || {
        cancel_flag
            .as_ref()
            .map(|f| f.load(std::sync::atomic::Ordering::Relaxed))
            .unwrap_or(false)
    };

    let cleanup = |state: &crate::state::AppState| {
        if let Some(id) = &download_id {
            state.finish_generic_download(id);
        }
    };

    if is_cancelled() {
        cleanup(&state);
        return Err("Download cancelled".to_string());
    }

    let mut resp = send_download_with_retry(|client| client.get(&file_url))
        .await
        .map_err(|e| {
            cleanup(&state);
            format!("Download failed: {e} (source: {:?})", e.source())
        })?;

    if !resp.status().is_success() {
        let status = resp.status();
        cleanup(&state);
        return Err(format!("Download failed: HTTP {}", status));
    }

    let expected_len = resp.content_length();

    let safe_name: String = file_name
        .chars()
        .map(|c| if "\\/:*?\"<>|".contains(c) { '_' } else { c })
        .collect();
    // Prefixed with the process id so two launches never collide over the
    // same leftover scratch file; a handful of small .mrpack files sitting
    // in the cache dir between runs is cheap enough not to bother cleaning
    // up eagerly.
    let dest = temp_dir.join(format!("{}_{}", std::process::id(), safe_name));

    let mut file = std::fs::File::create(&dest).map_err(|e| {
        cleanup(&state);
        format!("Failed to create file: {e}")
    })?;

    let fail = |state: &crate::state::AppState, dest: &std::path::PathBuf, msg: String| {
        let _ = std::fs::remove_file(dest);
        cleanup(state);
        msg
    };

    use std::io::Write;
    let mut received: u64 = 0;
    loop {
        if is_cancelled() {
            drop(file);
            return Err(fail(&state, &dest, "Download cancelled".to_string()));
        }
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                received += chunk.len() as u64;
                if let Err(e) = file.write_all(&chunk) {
                    drop(file);
                    return Err(fail(&state, &dest, format!("Failed to save file: {e}")));
                }
            }
            Ok(None) => break,
            Err(e) => {
                drop(file);
                return Err(fail(&state, &dest, format!("Failed to read download: {e}")));
            }
        }
    }
    drop(file);

    if let Some(expected) = expected_len {
        if received != expected {
            return Err(fail(
                &state,
                &dest,
                format!(
                    "Download incomplete: got {received} of {expected} bytes for {file_name}"
                ),
            ));
        }
    }

    cleanup(&state);
    Ok(dest.to_string_lossy().to_string())
}
// ── Persistent icon cache ────────────────────────────────────────────────
// Mirrors the Java client's ModIconCache: icon bytes are saved to disk once
// (keyed by a hash of the source URL) and served straight from disk on every
// later call, instead of the frontend hitting a remote <img src> — and
// therefore Modrinth — again on every app launch/list re-render. That
// on-disk persistence (not just caching the resolved URL) is what actually
// fixes icons "bugging out": a previously-loaded icon now always renders
// instantly from local disk, even if Modrinth is slow/unreachable/rate-
// limiting at the moment a mod list re-renders.
#[tauri::command]
pub async fn cache_mod_icon(
    app: tauri::AppHandle,
    url: String,
) -> Result<String, String> {
    use std::hash::{Hash, Hasher};
    use tauri::Manager;

    if url.is_empty() {
        return Err("Empty icon URL".to_string());
    }

    let state = app.state::<crate::state::AppState>();
    let cache_dir = state.data_dir.join("cache").join("mod_icons");
    std::fs::create_dir_all(&cache_dir)
        .map_err(|e| format!("Failed to create icon cache dir: {e}"))?;

    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    url.hash(&mut hasher);
    let hash = format!("{:016x}", hasher.finish());

    // Keep the original extension (falls back to .img) purely so the cached
    // file still opens fine in a file browser — the frontend doesn't care.
    let ext = url
        .rsplit('/')
        .next()
        .unwrap_or("")
        .rsplit('.')
        .next()
        .filter(|e| e.len() <= 5 && e.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or("img");
    let file = cache_dir.join(format!("{hash}.{ext}"));

    // Cache hit — instant, no network involved.
    if file.exists() {
        if let Ok(meta) = std::fs::metadata(&file) {
            if meta.len() > 0 {
                return Ok(file.to_string_lossy().to_string());
            }
        }
    }

    // Cache miss — fetch once and persist so every later call is a hit.
    let resp = send_with_retry(|client| client.get(&url))
        .await
        .map_err(|e| format!("Failed to fetch icon: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("Failed to fetch icon: HTTP {}", resp.status()));
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed to read icon: {e}"))?;

    std::fs::write(&file, &bytes).map_err(|e| format!("Failed to save icon: {e}"))?;

    Ok(file.to_string_lossy().to_string())
}

// ── Filter tag lookups (game versions / categories / licenses) ──────────────
// Populate the Discover tab's Game Version / Category / License dropdowns
// from Modrinth's own tag lists, instead of a hardcoded, quickly-stale set.

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoverGameVersion {
    pub version: String,
    pub version_type: String, // "release" | "snapshot" | "alpha" | "beta"
}

#[derive(Deserialize)]
struct RawGameVersion {
    version: String,
    version_type: String,
}

/// Returns Minecraft release versions, newest first (snapshots/alpha/beta
/// omitted to keep the picker focused on what most players search for).
#[tauri::command]
pub async fn discover_get_game_versions() -> Result<Vec<DiscoverGameVersion>, String> {
    let resp = send_with_retry(|client| client.get(format!("{MODRINTH_API}/tag/game_version")))
        .await
        .map_err(|e| format!("Failed to reach Modrinth: {e} (source: {:?})", e.source()))?;

    if !resp.status().is_success() {
        return Err(format!("Failed to fetch game versions: HTTP {}", resp.status()));
    }

    let raw: Vec<RawGameVersion> = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse game version list: {e}"))?;

    Ok(raw
        .into_iter()
        .filter(|v| v.version_type == "release")
        .map(|v| DiscoverGameVersion { version: v.version, version_type: v.version_type })
        .collect())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoverCategory {
    pub name: String,
    pub project_type: String,
    pub header: String,
}

#[derive(Deserialize)]
struct RawCategory {
    name: String,
    project_type: String,
    header: String,
}

/// Returns content categories (not loaders) for the given project type, in
/// the order Modrinth itself groups them under (its `header` field).
#[tauri::command]
pub async fn discover_get_categories(project_type: String) -> Result<Vec<DiscoverCategory>, String> {
    let resp = send_with_retry(|client| client.get(format!("{MODRINTH_API}/tag/category")))
        .await
        .map_err(|e| format!("Failed to reach Modrinth: {e} (source: {:?})", e.source()))?;

    if !resp.status().is_success() {
        return Err(format!("Failed to fetch categories: HTTP {}", resp.status()));
    }

    let raw: Vec<RawCategory> = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse category list: {e}"))?;

    // Loaders (fabric/forge/etc.) are technically returned under "resolutions"/
    // other headers with project_type mod too, but the loader picker already
    // covers those separately — exclude the known loader header if present.
    Ok(raw
        .into_iter()
        .filter(|c| c.project_type == project_type && c.header != "resolutions" && c.header != "performance impact")
        .map(|c| DiscoverCategory { name: c.name, project_type: c.project_type, header: c.header })
        .collect())
}

/// Returns resolution tags (16x-32x, 32x-48x, etc.) for the given project
/// type. On Modrinth these are just regular categories grouped under a
/// "resolutions" header for display, which `discover_get_categories`
/// deliberately excludes — this is the counterpart that returns *only*
/// that header, for resourcepacks' dedicated Resolution filter. The values
/// this returns are still plain category names, so they're sent to
/// `discover_search`'s `categories` facet the same way regular categories
/// are.
#[tauri::command]
pub async fn discover_get_resolutions(project_type: String) -> Result<Vec<DiscoverCategory>, String> {
    let resp = send_with_retry(|client| client.get(format!("{MODRINTH_API}/tag/category")))
        .await
        .map_err(|e| format!("Failed to reach Modrinth: {e} (source: {:?})", e.source()))?;

    if !resp.status().is_success() {
        return Err(format!("Failed to fetch categories: HTTP {}", resp.status()));
    }

    let raw: Vec<RawCategory> = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse category list: {e}"))?;

    Ok(raw
        .into_iter()
        .filter(|c| c.project_type == project_type && c.header == "resolutions")
        .map(|c| DiscoverCategory { name: c.name, project_type: c.project_type, header: c.header })
        .collect())
}

/// Returns performance impact tags (potato, low, medium, high, extreme) for shaders.
#[tauri::command]
pub async fn discover_get_performance_impacts(project_type: String) -> Result<Vec<DiscoverCategory>, String> {
    let resp = send_with_retry(|client| client.get(format!("{MODRINTH_API}/tag/category")))
        .await
        .map_err(|e| format!("Failed to reach Modrinth: {e} (source: {:?})", e.source()))?;

    if !resp.status().is_success() {
        return Err(format!("Failed to fetch performance impacts: HTTP {}", resp.status()));
    }

    let raw: Vec<RawCategory> = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse category list: {e}"))?;

    Ok(raw
        .into_iter()
        .filter(|c| c.project_type == project_type && (c.header.eq_ignore_ascii_case("performance impact") || c.header.eq_ignore_ascii_case("performance_impact") || c.header.eq_ignore_ascii_case("performance")))
        .map(|c| DiscoverCategory { name: c.name, project_type: c.project_type, header: c.header })
        .collect())
}

/// Returns feature tags (shadows, reflections, atmosphere, bloom, etc.) for shaders.
#[tauri::command]
pub async fn discover_get_features(project_type: String) -> Result<Vec<DiscoverCategory>, String> {
    let resp = send_with_retry(|client| client.get(format!("{MODRINTH_API}/tag/category")))
        .await
        .map_err(|e| format!("Failed to reach Modrinth: {e} (source: {:?})", e.source()))?;

    if !resp.status().is_success() {
        return Err(format!("Failed to fetch features: HTTP {}", resp.status()));
    }

    let raw: Vec<RawCategory> = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse category list: {e}"))?;

    Ok(raw
        .into_iter()
        .filter(|c| c.project_type == project_type && c.header.eq_ignore_ascii_case("features"))
        .map(|c| DiscoverCategory { name: c.name, project_type: c.project_type, header: c.header })
        .collect())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoverLicense {
    pub short: String,
    pub name: String,
}

#[derive(Deserialize)]
struct RawLicense {
    short: String,
    name: String,
}

/// Returns Modrinth's known SPDX license list for the License filter.
#[tauri::command]
pub async fn discover_get_licenses() -> Result<Vec<DiscoverLicense>, String> {
    let resp = send_with_retry(|client| client.get(format!("{MODRINTH_API}/tag/license")))
        .await
        .map_err(|e| format!("Failed to reach Modrinth: {e} (source: {:?})", e.source()))?;

    if !resp.status().is_success() {
        return Err(format!("Failed to fetch licenses: HTTP {}", resp.status()));
    }

    let raw: Vec<RawLicense> = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse license list: {e}"))?;

    Ok(raw
        .into_iter()
        .map(|l| DiscoverLicense { short: l.short, name: l.name })
        .collect())
}
