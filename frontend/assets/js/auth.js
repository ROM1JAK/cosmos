window.CosmosModules = window.CosmosModules || {};
window.CosmosModules.auth = { scope: 'auth', mode: 'module' };

function toggleNotifications() {
	notificationsEnabled = !notificationsEnabled;
	const btn = document.getElementById('btn-notif-toggle');
	if (btn) {
		btn.innerHTML = notificationsEnabled
			? '<i class="fa-solid fa-bell"></i> Notifs : ON'
			: '<i class="fa-solid fa-bell-slash"></i> Notifs : OFF';
		btn.style.opacity = notificationsEnabled ? '1' : '0.5';
	}
}

function openAccountUI() {
	if (PLAYER_ID) openUserSettingsModal();
	else openLoginModal();
}

// Page de connexion plein ecran : tant qu'on n'est pas connecte, l'application est masquee
function setLoginGateLoading(isLoading) {
	const loading = document.getElementById('auth-gate-loading');
	const form = document.getElementById('auth-gate-form');
	if (loading) loading.classList.toggle('hidden', !isLoading);
	if (form) form.classList.toggle('hidden', !!isLoading);
}

function setLoginSubmitting(isSubmitting) {
	const btn = document.getElementById('auth-gate-submit');
	if (!btn) return;
	btn.disabled = !!isSubmitting;
	btn.textContent = isSubmitting ? 'Connexion…' : 'Entrer';
}

function openLoginModal() {
	document.body.classList.add('auth-locked');
	const gate = document.getElementById('login-modal');
	if (gate) gate.classList.remove('hidden');
	setLoginGateLoading(false);
	setLoginSubmitting(false);
	const err = document.getElementById('login-error-msg');
	if (err) err.style.display = 'none';
	const pseudoInput = document.getElementById('loginPseudoInput');
	if (pseudoInput) {
		try { if (!pseudoInput.value) pseudoInput.value = localStorage.getItem('rp_username') || ''; } catch (_error) { /* stockage indisponible */ }
		const target = pseudoInput.value ? document.getElementById('loginCodeInput') : pseudoInput;
		if (target) setTimeout(() => target.focus(), 0);
	}
}

function closeLoginModal() {
	const gate = document.getElementById('login-modal');
	if (gate) gate.classList.add('hidden');
	document.body.classList.remove('auth-locked');
	setLoginSubmitting(false);
	const codeInput = document.getElementById('loginCodeInput');
	if (codeInput) codeInput.value = '';
}

function submitLogin() {
	const pseudoInput = document.getElementById('loginPseudoInput');
	const codeInput = document.getElementById('loginCodeInput');
	const pseudo = pseudoInput ? pseudoInput.value.trim() : '';
	const code = codeInput ? codeInput.value.trim() : '';
	const err = document.getElementById('login-error-msg');
	if (!pseudo || !code) {
		if (err) { err.textContent = 'Renseigne ton pseudo et ton code secret.'; err.style.display = 'block'; }
		return;
	}
	if (err) err.style.display = 'none';
	setLoginSubmitting(true);
	socket.emit('login_request', { username: pseudo, code: code });
}

function logoutUser() {
	if (confirm('Déconnexion ?')) {
		let token = null;
		try {
			token = localStorage.getItem('rp_token');
			['rp_username', 'rp_code', 'rp_token', 'saved_char_id', 'last_tab', 'last_tab_time', 'last_tab_user_id']
				.forEach(key => localStorage.removeItem(key));
		} catch (_error) { /* stockage indisponible */ }
		// Revoque le jeton de session cote serveur avant de recharger (repli apres 800 ms)
		let reloaded = false;
		const reload = () => { if (!reloaded) { reloaded = true; location.reload(); } };
		socket.emit('logout_session', { token }, reload);
		setTimeout(reload, 800);
	}
}

function openUserSettingsModal() {
	document.getElementById('settingsUsernameInput').value = USERNAME || '';
	// Le code secret n'est plus jamais renvoye par le serveur : champ masque
	const codeInput = document.getElementById('settingsCodeInput');
	if (codeInput) { codeInput.value = ''; codeInput.placeholder = 'Code secret (masqué)'; }
	if (typeof renderAdminElevationControls === 'function') renderAdminElevationControls();
	document.getElementById('settings-msg').textContent = '';
	const w = document.getElementById('admin-alert-btn-wrapper');
	if (w) {
		if (IS_ADMIN) w.classList.remove('hidden');
		else w.classList.add('hidden');
	}
	document.getElementById('user-settings-modal').classList.remove('hidden');
}

function closeUserSettingsModal() {
	document.getElementById('user-settings-modal').classList.add('hidden');
}

function toggleSecretVisibility() {
	const i = document.getElementById('settingsCodeInput');
	i.type = i.type === 'password' ? 'text' : 'password';
}

function submitUsernameChange() {
	const newName = document.getElementById('settingsUsernameInput').value.trim();
	if (newName && newName !== USERNAME) socket.emit('change_username', { userId: PLAYER_ID, newUsername: newName });
	else document.getElementById('settings-msg').textContent = 'Pas de changement.';
}

function changeTheme(themeName) {
	if (themeName === 'ombra') {
		openOmbra();
		return;
	}
	document.body.setAttribute('data-theme', themeName);
	document.querySelectorAll('.theme-swatch').forEach(btn => btn.classList.remove('active'));

	let activeColor = '#6c63ff';
	if (themeName === 'matrix') activeColor = '#00d4aa';
	if (themeName === 'blood') activeColor = '#ff4757';
	if (themeName === 'cyber') activeColor = '#f9ca24';

	const activeBtn = Array.from(document.querySelectorAll('.theme-swatch')).find(b => b.style.getPropertyValue('--swatch').trim() === activeColor);
	if (activeBtn) activeBtn.classList.add('active');

	if (PLAYER_ID) socket.emit('save_theme', { userId: PLAYER_ID, theme: themeName });
}

function handleOmbraOverlayClick(e) {
	if (e.target === document.getElementById('ombra-modal')) closeOmbra();
}

function openOmbra() {
	document.getElementById('ombra-modal').classList.remove('hidden');
	socket.emit('ombra_join', { alias: ombraAlias });
}

function closeOmbra() {
	document.getElementById('ombra-modal').classList.add('hidden');
	socket.emit('ombra_leave', { alias: ombraAlias });
}

function sendOmbraMessage() {
	const input = document.getElementById('ombraInput');
	const content = input.value.trim();
	if (!content) return;
	socket.emit('ombra_message', {
		alias: ombraAlias,
		content,
		ownerId: PLAYER_ID,
		date: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
	});
	input.value = '';
}

function appendOmbraMessage(id, alias, content, date, isSelf) {
	const messages = document.getElementById('ombra-messages');
	if (!messages) return;
	const div = document.createElement('div');
	div.className = `ombra-msg ${isSelf ? 'ombra-self' : ''}`;
	div.id = `ombra-${id}`;
	const canDel = isSelf || IS_ADMIN;
	const safeId = String(id ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
	const delBtn = canDel ? `<button class="ombra-del-btn" onclick="deleteOmbraMsg('${safeId}')" title="Supprimer"><i class="fa-solid fa-trash"></i></button>` : '';
	div.innerHTML = `<span class="ombra-alias">${escapeHtml(alias)}</span><span class="ombra-content">${escapeHtml(content)}</span><span class="ombra-time">${escapeHtml(date)}</span>${delBtn}`;
	messages.appendChild(div);
	messages.scrollTop = messages.scrollHeight;
}

function deleteOmbraMsg(id) {
	if (!confirm('Supprimer ce message Ombra ?')) return;
	socket.emit('ombra_delete_message', { msgId: id, requesterId: PLAYER_ID });
}

function syncAdminNavVisibility() {
	const adminBtn = document.getElementById('btn-view-admin');
	if (!adminBtn) return;
	adminBtn.classList.toggle('hidden', !IS_ADMIN);
}

function checkAutoLogin() {
	let savedUser = null;
	let savedCode = null;
	let savedToken = null;
	try {
		savedUser = localStorage.getItem('rp_username');
		savedCode = localStorage.getItem('rp_code');
		savedToken = localStorage.getItem('rp_token');
	} catch (_error) { /* stockage indisponible (mode privé, cookies bloqués) */ }
	// Jeton de session opaque (prioritaire) ; ancien rp_code : une derniere connexion puis migration vers un jeton
	// Reconnexion socket alors qu'on est deja connecte : on se re-authentifie sans reafficher la page
	const alreadyLoggedIn = typeof PLAYER_ID !== 'undefined' && !!PLAYER_ID;
	if (savedToken) { if (!alreadyLoggedIn) setLoginGateLoading(true); socket.emit('login_with_token', { token: savedToken }); }
	else if (savedUser && savedCode) { if (!alreadyLoggedIn) setLoginGateLoading(true); socket.emit('login_request', { username: savedUser, code: savedCode }); }
	else openLoginModal();
}
