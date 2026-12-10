// ══════════════════════════════════════════════════════════════════
// ACCOUNTS MANAGER MODAL (lazy-loaded on first open)
// ══════════════════════════════════════════════════════════════════

let _closeTimer = null;

export function cancelAccountManagerClose() {
  if (_closeTimer) {
    clearTimeout(_closeTimer);
    _closeTimer = null;
  }
}

export function initAccountManagerModal({
  invoke,
  api,
  showToast,
  refreshAccountUI,
  showAccountView,
  createDeviceSignInFlow,
  isUsernameInappropriate,
  stopAccountManagerAutoRefresh,
}) {
  const modalOverlay = document.getElementById('account-modal-overlay');
  const closeBtn = document.getElementById('btn-close-account-modal');
  const doneBtn = document.getElementById('btn-done-account-modal');
  const createBtn = document.getElementById('btn-modal-add-account');
  const usernameInput = document.getElementById('modal-new-username');
  const showAddBtn = document.getElementById('btn-show-add-account');
  const choiceMsaBtn = document.getElementById('btn-choice-msa');
  const choiceOfflineBtn = document.getElementById('btn-choice-offline');
  const choiceElybyBtn = document.getElementById('btn-choice-elyby');
  const elybyIdleEl = document.getElementById('elyby-oauth-idle');
  const elybyWaitingEl = document.getElementById('elyby-oauth-waiting');
  const elybyOauthLoginBtn = document.getElementById('btn-elyby-oauth-login');
  const elybyOauthOpenAgainBtn = document.getElementById('btn-elyby-oauth-open-again');
  const elybyOauthCancelBtn = document.getElementById('btn-elyby-oauth-cancel');
  const elybyErrorEl = document.getElementById('elyby-error');
  const backBtns = document.querySelectorAll('.btn-back-to-choices');

  // Device-code sign-in elements
  const methodChoice = document.getElementById('msa-method-choice');
  const devicePanel = document.getElementById('msa-device-panel');
  const deviceLoginBtn = document.getElementById('btn-msa-device-login');
  const deviceOpenBtn = document.getElementById('btn-msa-device-open');
  const deviceCancelBtn = document.getElementById('btn-msa-device-cancel');

  const deviceFlow = createDeviceSignInFlow({
    methodChoiceEl: methodChoice,
    devicePanelEl: devicePanel,
    deviceCodeEl: document.getElementById('msa-device-code'),
    deviceStatusEl: document.getElementById('msa-device-status'),
    onSuccess: async (account) => {
      await refreshAccountUI();
      showToast(`Signed in as ${account.username || 'Microsoft account'}!`, 'success');
    },
  });

  // Dim the code until Microsoft hands one back.
  const amCodeEl = document.getElementById('msa-device-code');
  if (amCodeEl) {
    const mark = () => amCodeEl.classList.toggle('ready', !amCodeEl.textContent.includes('—'));
    new MutationObserver(mark).observe(amCodeEl, { childList: true, characterData: true, subtree: true });
    mark();
  }

  function startDeviceCodeSignIn() {
    return deviceFlow.start();
  }

  function backToMethodChoice() {
    deviceFlow.cancel();
  }

  // "+ Add Account" (shown once accounts already exist) -> same choice screen
  if (showAddBtn) {
    showAddBtn.addEventListener('click', () => showAccountView('empty'));
  }

  if (choiceMsaBtn) {
    choiceMsaBtn.addEventListener('click', () => {
      backToMethodChoice();
      showAccountView('msa');
    });
  }

  if (choiceOfflineBtn) {
    choiceOfflineBtn.addEventListener('click', () => {
      showAccountView('offline');
      if (usernameInput) usernameInput.focus();
    });
  }

  function openUrlInBrowser(url) {
    invoke('open_url_in_browser', { url }).catch((e) => {
      console.error('Failed to open browser for Ely.by sign-in:', e);
    });
  }

  let elybyPollTimer = null;
  function stopElybyPolling() {
    if (elybyPollTimer) {
      clearInterval(elybyPollTimer);
      elybyPollTimer = null;
    }
  }

  function resetElybyPanel() {
    stopElybyPolling();
    if (elybyIdleEl) elybyIdleEl.classList.remove('hidden');
    if (elybyWaitingEl) elybyWaitingEl.classList.add('hidden');
    if (elybyOauthCancelBtn) elybyOauthCancelBtn.classList.add('hidden');
    if (elybyErrorEl) elybyErrorEl.classList.add('hidden');
  }

  async function startElybyOauthSignIn() {
    if (elybyErrorEl) elybyErrorEl.classList.add('hidden');
    let authorizeUrl;
    try {
      authorizeUrl = await api.elybyOauthStart();
    } catch (err) {
      if (elybyErrorEl) {
        elybyErrorEl.textContent = typeof err === 'string' ? err : 'Could not start Ely.by sign-in.';
        elybyErrorEl.classList.remove('hidden');
      }
      return;
    }

    if (elybyIdleEl) elybyIdleEl.classList.add('hidden');
    if (elybyWaitingEl) elybyWaitingEl.classList.remove('hidden');
    if (elybyOauthCancelBtn) elybyOauthCancelBtn.classList.remove('hidden');
    openUrlInBrowser(authorizeUrl);

    stopElybyPolling();
    elybyPollTimer = setInterval(async () => {
      try {
        const account = await api.elybyOauthPoll();
        if (account) {
          stopElybyPolling();
          resetElybyPanel();
          await refreshAccountUI();
          showAccountView('list');
          showToast(`Signed in as ${account.username || 'Ely.by account'}!`, 'success');
        }
      } catch (err) {
        stopElybyPolling();
        if (elybyWaitingEl) elybyWaitingEl.classList.add('hidden');
        if (elybyIdleEl) elybyIdleEl.classList.remove('hidden');
        if (elybyOauthCancelBtn) elybyOauthCancelBtn.classList.add('hidden');
        if (elybyErrorEl) {
          elybyErrorEl.textContent = typeof err === 'string' ? err : 'Ely.by sign-in failed.';
          elybyErrorEl.classList.remove('hidden');
        }
      }
    }, 2000);
  }

  async function cancelElybyOauthSignIn() {
    stopElybyPolling();
    try { await api.elybyOauthCancel(); } catch (_) { /* best-effort */ }
    resetElybyPanel();
  }

  if (choiceElybyBtn) {
    choiceElybyBtn.addEventListener('click', () => {
      resetElybyPanel();
      showAccountView('elyby');
    });
  }
  if (elybyOauthLoginBtn) {
    elybyOauthLoginBtn.addEventListener('click', startElybyOauthSignIn);
  }
  if (elybyOauthOpenAgainBtn) {
    elybyOauthOpenAgainBtn.addEventListener('click', async () => {
      await cancelElybyOauthSignIn();
      startElybyOauthSignIn();
    });
  }
  if (elybyOauthCancelBtn) {
    elybyOauthCancelBtn.addEventListener('click', cancelElybyOauthSignIn);
  }

  backBtns.forEach(btn => {
    btn.addEventListener('click', async () => {
      backToMethodChoice();
      cancelElybyOauthSignIn();
      const accounts = await api.getAccounts().catch(() => []);
      showAccountView(accounts.length === 0 ? 'empty' : 'list');
    });
  });

  if (deviceLoginBtn) {
    deviceLoginBtn.addEventListener('click', startDeviceCodeSignIn);
  }

  if (deviceOpenBtn) {
    deviceOpenBtn.addEventListener('click', () => {
      deviceFlow.openVerificationLink();
    });
  }

  if (deviceCancelBtn) {
    deviceCancelBtn.addEventListener('click', backToMethodChoice);
  }

  // Close modal functions
  const closeModal = () => {
    if (!modalOverlay || modalOverlay.classList.contains('hidden') || modalOverlay.classList.contains('closing')) return;
    deviceFlow.stopDevicePolling();
    cancelElybyOauthSignIn();
    stopAccountManagerAutoRefresh();
    modalOverlay.classList.add('closing');
    cancelAccountManagerClose();
    _closeTimer = setTimeout(() => {
      _closeTimer = null;
      modalOverlay.classList.add('hidden');
      modalOverlay.classList.remove('closing');
    }, 210);
  };

  if (closeBtn) closeBtn.addEventListener('click', closeModal);
  if (doneBtn) doneBtn.addEventListener('click', closeModal);

  // Close on backdrop click
  if (modalOverlay) {
    modalOverlay.addEventListener('click', (e) => {
      if (e.target === modalOverlay) closeModal();
    });
  }

  // Create account handler
  async function handleCreateAccount() {
    if (!usernameInput) return;
    const username = usernameInput.value.trim();
    if (!username) {
      showToast('Please enter a username', 'warning');
      return;
    }
    if (username.length > 16) {
      showToast('Username must be 16 characters or less', 'warning');
      return;
    }
    if (isUsernameInappropriate(username)) {
      showToast("That name isn't allowed. Please pick another.", 'warning');
      return;
    }

    try {
      await api.addOfflineAccount(username);
      usernameInput.value = '';
      await refreshAccountUI();
      showToast(`Account "${username}" created!`, 'success');
    } catch (err) {
      showToast(String(err), 'error');
    }
  }

  if (createBtn) {
    createBtn.addEventListener('click', (e) => {
      e.preventDefault();
      handleCreateAccount();
    });
  }

  if (usernameInput) {
    usernameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleCreateAccount();
      }
    });
  }
}
