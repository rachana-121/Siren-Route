/**
 * SirenRoute Main Application Coordinator
 * Handles cinematic intro with sound/voice, mandatory full-screen login gate,
 * server-synced user profile & points, on-demand map visibility, and settings.
 */
const AppModule = (() => {
    const API_BASE = window.location.origin.startsWith('http')
        ? window.location.origin
        : 'http://localhost:5001';

    let userLocation = null;
    let authToken = localStorage.getItem('sirenroute_auth_token') || null;
    let currentUser = null;
    let authMode = 'login';
    let appInitialized = false;

    let vehicleMode = localStorage.getItem('sirenroute_vehicle') || 'two_wheeler';
    let voiceAlertsEnabled = localStorage.getItem('sirenroute_voice_alerts') !== 'false';
    let alertDistance = parseInt(localStorage.getItem('sirenroute_alert_distance') || '150', 10);

    function init() {
        // Clear any old local-only points
        localStorage.removeItem('sirenroute_points');
        localStorage.removeItem('sirenroute_my_reports');
        localStorage.removeItem('sirenroute_my_verified');

        bindIntroEvents();
        bindAuthEvents();
        checkSessionSilently();
    }

    /* =====================================================
       NETFLIX-STYLE INTRO SPLASH + CHIME & VOICE
       ===================================================== */
    function bindIntroEvents() {
        const enterBtn = document.getElementById('enterAppBtn');
        const splash = document.getElementById('introSplash');

        if (enterBtn && splash) {
            enterBtn.addEventListener('click', () => {
                playWelcomeIntroAudio();
                splash.classList.add('fade-out');
                setTimeout(() => {
                    splash.style.display = 'none';
                    revealAfterIntro();
                }, 650);
            });
        } else {
            revealAfterIntro();
        }
    }

    function playWelcomeIntroAudio() {
        // 1. Cinematic chord chime via Web Audio API
        try {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (AudioCtx) {
                const ctx = new AudioCtx();
                const now = ctx.currentTime;
                const notes = [261.63, 329.63, 392.0, 523.25]; // C major rising chord
                notes.forEach((freq, idx) => {
                    const osc = ctx.createOscillator();
                    const gain = ctx.createGain();
                    osc.type = 'triangle';
                    osc.frequency.setValueAtTime(freq, now + idx * 0.08);
                    gain.gain.setValueAtTime(0.001, now + idx * 0.08);
                    gain.gain.exponentialRampToValueAtTime(0.14, now + idx * 0.08 + 0.05);
                    gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.08 + 0.7);
                    osc.connect(gain);
                    gain.connect(ctx.destination);
                    osc.start(now + idx * 0.08);
                    osc.stop(now + idx * 0.08 + 0.72);
                });
            }
        } catch (e) {
            console.warn('Intro chime skipped:', e);
        }

        // 2. Spoken "Welcome to SirenRoute"
        try {
            if ('speechSynthesis' in window) {
                window.speechSynthesis.cancel();
                const msg = new SpeechSynthesisUtterance('Welcome to SirenRoute');
                msg.rate = 0.98;
                msg.pitch = 1.05;
                msg.volume = 1.0;
                window.speechSynthesis.speak(msg);
            }
        } catch (e) {
            console.warn('Intro voice skipped:', e);
        }
    }

    async function checkSessionSilently() {
        if (!authToken) {
            currentUser = null;
            return;
        }
        try {
            const res = await fetch(`${API_BASE}/api/auth/me`, {
                headers: { 'Authorization': `Bearer ${authToken}` }
            });
            if (res.ok) {
                const data = await res.json();
                if (data.authenticated && data.user) {
                    currentUser = data.user;
                } else {
                    authToken = null;
                    currentUser = null;
                    localStorage.removeItem('sirenroute_auth_token');
                }
            }
        } catch (e) {
            console.warn('Session check note:', e);
        }
    }

    function revealAfterIntro() {
        if (currentUser) {
            unlockApp();
        } else {
            showAuthGate();
        }
    }

    function showAuthGate() {
        const authOverlay = document.getElementById('authOverlay');
        const appLayout = document.getElementById('appLayout');
        if (appLayout) appLayout.style.display = 'none';
        if (authOverlay) authOverlay.style.display = 'flex';
    }

    function unlockApp() {
        const authOverlay = document.getElementById('authOverlay');
        const appLayout = document.getElementById('appLayout');
        if (authOverlay) authOverlay.style.display = 'none';
        if (appLayout) appLayout.style.display = 'flex';

        if (!appInitialized) {
            appInitialized = true;
            MapModule.init();
            ReportsModule.init();
            RoutesModule.init();
            bindGlobalEvents();
            bindSettingsEvents();
            updateVehicleUI();
            updateAudioToggleUI();
            updateMapVisibility('routesTab');
            checkBackendHealth();
            requestUserLocation();

            setInterval(() => {
                if (currentUser) {
                    checkBackendHealth();
                    ReportsModule.loadHazards();
                }
            }, 45000);
        } else {
            ReportsModule.loadHazards();
            setTimeout(() => MapModule.invalidateSize(), 200);
        }

        renderAuthUI();
    }

    /* =====================================================
       AUTHENTICATION
       ===================================================== */
    function bindAuthEvents() {
        const loginModeBtn = document.getElementById('authModeLoginBtn');
        const registerModeBtn = document.getElementById('authModeRegisterBtn');
        const authForm = document.getElementById('authForm');

        if (loginModeBtn) loginModeBtn.addEventListener('click', () => setAuthMode('login'));
        if (registerModeBtn) registerModeBtn.addEventListener('click', () => setAuthMode('register'));
        if (authForm) authForm.addEventListener('submit', handleAuthSubmit);
    }

    function setAuthMode(mode) {
        authMode = mode;
        const loginBtn = document.getElementById('authModeLoginBtn');
        const regBtn = document.getElementById('authModeRegisterBtn');
        const nameGroup = document.getElementById('authDisplayNameGroup');
        const submitBtn = document.getElementById('authSubmitBtn');
        const errBox = document.getElementById('authErrorMsg');

        if (errBox) errBox.style.display = 'none';

        if (mode === 'register') {
            if (loginBtn) loginBtn.classList.remove('active');
            if (regBtn) regBtn.classList.add('active');
            if (nameGroup) nameGroup.style.display = 'flex';
            if (submitBtn) submitBtn.innerHTML = '<i class="fa-solid fa-user-plus"></i> Create Account';
        } else {
            if (loginBtn) loginBtn.classList.add('active');
            if (regBtn) regBtn.classList.remove('active');
            if (nameGroup) nameGroup.style.display = 'none';
            if (submitBtn) submitBtn.innerHTML = '<i class="fa-solid fa-right-to-bracket"></i> Log In to SirenRoute';
        }
    }

    async function handleAuthSubmit(e) {
        e.preventDefault();
        const username = (document.getElementById('authUsername')?.value || '').trim();
        const password = document.getElementById('authPassword')?.value || '';
        const displayName = (document.getElementById('authDisplayName')?.value || '').trim();
        const errBox = document.getElementById('authErrorMsg');
        const submitBtn = document.getElementById('authSubmitBtn');

        if (errBox) errBox.style.display = 'none';
        if (submitBtn) submitBtn.disabled = true;

        const endpoint = authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
        const payload = authMode === 'register'
            ? { username, password, display_name: displayName || username }
            : { username, password };

        try {
            const res = await fetch(`${API_BASE}${endpoint}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Authentication failed');

            authToken = data.token;
            localStorage.setItem('sirenroute_auth_token', authToken);
            currentUser = data.user;

            document.getElementById('authPassword').value = '';
            unlockApp();
            showToast(data.message || `Welcome, ${currentUser.display_name}!`, 'success');
        } catch (err) {
            if (errBox) {
                errBox.textContent = err.message;
                errBox.style.display = 'block';
            }
            showToast(err.message, 'error');
        } finally {
            if (submitBtn) submitBtn.disabled = false;
        }
    }

    async function fetchCurrentUser() {
        if (!authToken) return;
        try {
            const res = await fetch(`${API_BASE}/api/auth/me`, {
                headers: { 'Authorization': `Bearer ${authToken}` }
            });
            if (res.ok) {
                const data = await res.json();
                if (data.authenticated && data.user) {
                    currentUser = data.user;
                    renderAuthUI();
                } else {
                    handleLogout();
                }
            }
        } catch (e) {
            console.warn('Could not refresh user:', e);
        }
    }

    async function handleLogout() {
        if (authToken) {
            try {
                await fetch(`${API_BASE}/api/auth/logout`, {
                    method: 'POST',
                    headers: { 'Authorization': `Bearer ${authToken}` }
                });
            } catch (e) {
                console.warn('Logout note:', e);
            }
        }
        authToken = null;
        currentUser = null;
        localStorage.removeItem('sirenroute_auth_token');
        if (typeof RoutesModule !== 'undefined' && RoutesModule.stopLiveNavigation) {
            RoutesModule.stopLiveNavigation(true);
        }
        showAuthGate();
        showToast('Logged out successfully', 'info');
    }

    function setCurrentUser(user) {
        currentUser = user;
        renderAuthUI();
    }

    function renderAuthUI() {
        if (!currentUser) return;

        const pts = Number(currentUser.points || 0);
        const reportsFiled = Number(currentUser.reports_filed || 0);
        const reportsVerified = Number(currentUser.reports_verified || 0);

        const nameEl = document.getElementById('profileUserName');
        const adminBadge = document.getElementById('profileAdminBadge');
        const navPoints = document.getElementById('navPointsCount');
        const profilePoints = document.getElementById('profilePointsVal');

        if (nameEl) nameEl.textContent = currentUser.display_name || currentUser.username;
        if (adminBadge) adminBadge.style.display = currentUser.is_admin ? 'inline-block' : 'none';
        if (navPoints) navPoints.textContent = pts;
        if (profilePoints) profilePoints.textContent = pts;

        let tierTitle = 'Level 1: Road Scout';
        let currentFloor = 0;
        let nextTarget = 150;
        let nextLabel = 'Level 2 (Road Sentinel): 150 PTS';

        if (pts >= 400) {
            tierTitle = 'Level 3: City Guardian';
            currentFloor = 400;
            nextTarget = 800;
            nextLabel = 'Level 4 (Safety Legend): 800 PTS';
        } else if (pts >= 150) {
            tierTitle = 'Level 2: Road Sentinel';
            currentFloor = 150;
            nextTarget = 400;
            nextLabel = 'Level 3 (City Guardian): 400 PTS';
        }

        const rankBadge = document.getElementById('profileRankBadge');
        if (rankBadge) rankBadge.innerHTML = `<i class="fa-solid fa-shield"></i> ${tierTitle}`;

        const pct = pts === 0 ? 0 : Math.min(100, Math.max(5, Math.round(((pts - currentFloor) / (nextTarget - currentFloor)) * 100)));
        const fill = document.getElementById('profileProgressFill');
        if (fill) fill.style.width = `${pct}%`;

        const curLabel = document.getElementById('profileCurrentTierLabel');
        const nxtLabel = document.getElementById('profileNextTierLabel');
        if (curLabel) curLabel.textContent = `${tierTitle.split(':')[0]}: ${pts} PTS`;
        if (nxtLabel) nxtLabel.textContent = nextLabel;

        const repEl = document.getElementById('statsReportCount');
        const verEl = document.getElementById('statsVerifiedCount');
        const drvEl = document.getElementById('statsDriversProtected');
        if (repEl) repEl.textContent = reportsFiled;
        if (verEl) verEl.textContent = reportsVerified;
        if (drvEl) drvEl.textContent = reportsVerified * 35;
    }

    /* =====================================================
       NAVIGATION & MAP VISIBILITY
       ===================================================== */
    function updateMapVisibility(tabId) {
        const mainContainer = document.querySelector('.main-container');
        if (!mainContainer) return;

        if (tabId === 'routesTab') {
            mainContainer.classList.add('show-map');
            setTimeout(() => {
                if (typeof MapModule !== 'undefined' && MapModule.invalidateSize) {
                    MapModule.invalidateSize();
                }
            }, 220);
        } else {
            mainContainer.classList.remove('show-map');
        }
    }

    function bindGlobalEvents() {
        const tabBtns = document.querySelectorAll('.tab-btn');
        tabBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                const targetTabId = btn.getAttribute('data-tab');

                tabBtns.forEach(b => b.classList.remove('active'));
                btn.classList.add('active');

                document.querySelectorAll('.tab-pane').forEach(pane => pane.classList.remove('active'));
                const targetPane = document.getElementById(targetTabId);
                if (targetPane) targetPane.classList.add('active');

                updateMapVisibility(targetTabId);

                if (targetTabId !== 'routesTab' && typeof RoutesModule !== 'undefined' && RoutesModule.stopLiveNavigation) {
                    RoutesModule.stopLiveNavigation(true);
                }

                if (targetTabId === 'civicTab' || targetTabId === 'hazardsTab') {
                    ReportsModule.loadHazards();
                }

                if (targetTabId === 'rewardsTab') {
                    fetchCurrentUser();
                }
            });
        });

        const logoutBtn = document.getElementById('logoutBtn');
        const navLogoutBtn = document.getElementById('navLogoutBtn');
        if (logoutBtn) logoutBtn.addEventListener('click', handleLogout);
        if (navLogoutBtn) navLogoutBtn.addEventListener('click', handleLogout);

        const toggleSidebarBtn = document.getElementById('toggleSidebarBtn');
        const sidebar = document.getElementById('sidebar');
        if (toggleSidebarBtn && sidebar) {
            toggleSidebarBtn.addEventListener('click', () => sidebar.classList.toggle('open'));
        }

        const navVehiclePill = document.getElementById('navVehiclePill');
        if (navVehiclePill) navVehiclePill.addEventListener('click', () => switchTab('settingsTab'));

        const navAudioToggle = document.getElementById('navAudioToggle');
        if (navAudioToggle) {
            navAudioToggle.addEventListener('click', () => {
                voiceAlertsEnabled = !voiceAlertsEnabled;
                localStorage.setItem('sirenroute_voice_alerts', voiceAlertsEnabled);
                updateAudioToggleUI();
                showToast(voiceAlertsEnabled ? 'Voice alerts activated' : 'Voice alerts muted', 'info');
            });
        }

        const navPointsPill = document.getElementById('navPointsPill');
        if (navPointsPill) navPointsPill.addEventListener('click', () => switchTab('rewardsTab'));

        const navHazardsPill = document.getElementById('navHazardsPill');
        if (navHazardsPill) navHazardsPill.addEventListener('click', () => switchTab('hazardsTab'));

        const locateMeBtn = document.getElementById('locateMeBtn');
        if (locateMeBtn) locateMeBtn.addEventListener('click', () => requestUserLocation(true));

        const refreshBtn = document.getElementById('refreshHazardsBtn');
        if (refreshBtn) {
            refreshBtn.addEventListener('click', () => {
                ReportsModule.loadHazards();
                showToast('Live hazards refreshed', 'info');
            });
        }

        const quickReportBtn = document.getElementById('quickReportBtn');
        if (quickReportBtn) {
            quickReportBtn.addEventListener('click', () => {
                const center = MapModule.getCenter();
                document.getElementById('hazardLat').value = center.lat.toFixed(5);
                document.getElementById('hazardLon').value = center.lng.toFixed(5);
                switchTab('reportTab');
            });
        }

        const cancelPickerBtn = document.getElementById('cancelPickerBtn');
        if (cancelPickerBtn) {
            cancelPickerBtn.addEventListener('click', () => {
                MapModule.disablePickerMode();
                showToast('Location selection cancelled', 'info');
            });
        }

        const enableGpsBtn = document.getElementById('enableGpsBtn');
        if (enableGpsBtn) enableGpsBtn.addEventListener('click', () => requestUserLocation(true, true));

        const adjustPinBtn = document.getElementById('adjustPinBtn');
        if (adjustPinBtn) {
            adjustPinBtn.addEventListener('click', () => {
                MapModule.enablePickerMode((coords) => {
                    setUserLocationManual(coords.lat, coords.lng, 'Pinned Location');
                }, 'Click anywhere on the map to place your exact location pin');
            });
        }
    }

    function bindSettingsEvents() {
        const vehicleCards = document.querySelectorAll('.vehicle-card');
        vehicleCards.forEach(card => {
            card.addEventListener('click', () => {
                vehicleCards.forEach(c => c.classList.remove('active'));
                card.classList.add('active');
                vehicleMode = card.getAttribute('data-vehicle');
                localStorage.setItem('sirenroute_vehicle', vehicleMode);
                updateVehicleUI();
                showToast(`Vehicle mode switched to ${card.querySelector('strong').textContent}`, 'success');
            });
        });

        const voiceSwitch = document.getElementById('settingVoiceEnabled');
        if (voiceSwitch) {
            voiceSwitch.checked = voiceAlertsEnabled;
            voiceSwitch.addEventListener('change', (e) => {
                voiceAlertsEnabled = e.target.checked;
                localStorage.setItem('sirenroute_voice_alerts', voiceAlertsEnabled);
                updateAudioToggleUI();
            });
        }

        const distSlider = document.getElementById('settingAlertDistance');
        const distVal = document.getElementById('distVal');
        if (distSlider && distVal) {
            distSlider.value = alertDistance;
            distVal.textContent = alertDistance;
            distSlider.addEventListener('input', (e) => {
                alertDistance = parseInt(e.target.value, 10);
                distVal.textContent = alertDistance;
                localStorage.setItem('sirenroute_alert_distance', alertDistance);
            });
        }

        const testVoiceBtn = document.getElementById('testVoiceBtn');
        if (testVoiceBtn) {
            testVoiceBtn.addEventListener('click', () => {
                RoutesModule.playRadioAlert('SirenRoute Voice System Online. Ready for hazard-aware navigation.');
                showToast('Playing sample voice announcement...', 'info');
            });
        }

        const mapThemeSelect = document.getElementById('settingMapTheme');
        if (mapThemeSelect) {
            mapThemeSelect.addEventListener('change', (e) => {
                MapModule.changeTileLayer(e.target.value);
                showToast(`Map theme updated`, 'info');
            });
        }

        const saveKeyBtn = document.getElementById('saveGeminiKeyBtn');
        const keyInput = document.getElementById('settingGeminiKey');
        if (saveKeyBtn && keyInput) {
            saveKeyBtn.addEventListener('click', () => {
                const key = keyInput.value.trim();
                if (key) {
                    localStorage.setItem('sirenroute_gemini_key', key);
                    showToast('Gemini API key saved!', 'success');
                } else {
                    localStorage.removeItem('sirenroute_gemini_key');
                    showToast('Key cleared', 'info');
                }
            });
        }

        const resetDemoBtn = document.getElementById('resetDemoBtn');
        if (resetDemoBtn) {
            resetDemoBtn.addEventListener('click', async () => {
                if (!confirm('Reload pitch demo scenario?')) return;
                try {
                    const res = await fetch(`${API_BASE}/demo/reset`, { method: 'POST' });
                    if (res.ok) {
                        showToast('Demo scenario reloaded!', 'success');
                        ReportsModule.loadHazards();
                    }
                } catch {
                    showToast('Could not reset demo data', 'error');
                }
            });
        }

        const runDiagnosticsBtn = document.getElementById('runDiagnosticsBtn');
        if (runDiagnosticsBtn) runDiagnosticsBtn.addEventListener('click', () => runDiagnostics(true));
    }

    function switchTab(tabId) {
        const tabBtn = document.querySelector(`[data-tab="${tabId}"]`);
        if (tabBtn) tabBtn.click();
    }

    function updateVehicleUI() {
        const icon = document.getElementById('navVehicleIcon');
        const label = document.getElementById('navVehicleLabel');
        if (!icon || !label) return;

        if (vehicleMode === 'two_wheeler') {
            icon.className = 'fa-solid fa-motorcycle';
            label.textContent = 'Two-Wheeler';
        } else if (vehicleMode === 'car') {
            icon.className = 'fa-solid fa-car';
            label.textContent = 'Passenger Car';
        } else {
            icon.className = 'fa-solid fa-truck-fast';
            label.textContent = 'Fleet / Logistics';
        }

        document.querySelectorAll('.vehicle-card').forEach(card => {
            if (card.getAttribute('data-vehicle') === vehicleMode) card.classList.add('active');
            else card.classList.remove('active');
        });
    }

    function updateAudioToggleUI() {
        const toggle = document.getElementById('navAudioToggle');
        const label = document.getElementById('navAudioLabel');
        const icon = document.getElementById('navAudioIcon');
        const voiceSwitch = document.getElementById('settingVoiceEnabled');

        if (toggle && label && icon) {
            if (voiceAlertsEnabled) {
                toggle.className = 'nav-pill nav-audio-pill active';
                label.textContent = 'Voice Alerts: ON';
                icon.className = 'fa-solid fa-volume-high';
            } else {
                toggle.className = 'nav-pill nav-audio-pill muted';
                label.textContent = 'Voice Alerts: OFF';
                icon.className = 'fa-solid fa-volume-xmark';
            }
        }
        if (voiceSwitch) voiceSwitch.checked = voiceAlertsEnabled;
    }

    async function checkBackendHealth() {
        await runDiagnostics(false);
    }

    async function runDiagnostics(showToastAlert = false) {
        const t0 = performance.now();
        let isOnline = false;
        let pingMs = 0;
        let healthData = null;

        try {
            const res = await fetch(`${API_BASE}/health`, { cache: 'no-store' });
            pingMs = Math.max(1, Math.round(performance.now() - t0));
            if (res.ok) {
                isOnline = true;
                healthData = await res.json();
            }
        } catch (e) {
            console.warn('Diagnostics ping failed:', e);
        }

        updateDiagnosticsUI(isOnline, pingMs, healthData);
        if (showToastAlert) {
            showToast(isOnline ? `System Operational • ${pingMs}ms` : 'Backend unreachable', isOnline ? 'success' : 'error');
        }
    }

    function updateDiagnosticsUI(isOnline, pingMs, healthData) {
        const diagBackendStatus = document.getElementById('diagBackendStatus');
        const diagBackendPing = document.getElementById('diagBackendPing');
        const diagAiStatus = document.getElementById('diagAiStatus');
        const diagAiBadge = document.getElementById('diagAiBadge');

        if (diagBackendStatus) {
            diagBackendStatus.innerHTML = isOnline
                ? '<span class="status-indicator"></span> Online'
                : '<span class="status-indicator" style="background:#ef4444;"></span> Disconnected';
            diagBackendStatus.style.color = isOnline ? '#059669' : '#dc2626';
        }
        if (diagBackendPing) {
            diagBackendPing.textContent = isOnline ? `${pingMs}ms` : 'Timeout';
            diagBackendPing.className = isOnline ? 'diag-badge text-success' : 'diag-badge text-danger';
        }
        if (diagAiStatus && diagAiBadge) {
            const modelName = healthData?.model || 'Gemini 3.5 Flash';
            diagAiStatus.textContent = isOnline && healthData?.gemini_configured
                ? `${modelName} (Cloud Active)`
                : `${modelName} (Ready)`;
            diagAiBadge.textContent = isOnline ? 'Online' : 'Offline';
        }
    }

    function setBackendStatus(isOnline) {
        updateDiagnosticsUI(isOnline, 0, null);
    }

    async function requestUserLocation(panTo = false, explicitUserClick = false) {
        let hasGps = false;

        const applyLocation = (lat, lon, accuracy, label, isGps = false) => {
            userLocation = { lat, lon, accuracy, label, isGps };
            MapModule.setUserLocation(lat, lon, accuracy);

            const startInput = document.getElementById('routeStart');
            if (startInput && (!startInput.value || startInput.value.includes('Location'))) {
                startInput.value = isGps ? 'My Current Location' : `Current Area (${label})`;
                startInput.dataset.lat = lat;
                startInput.dataset.lon = lon;
            }

            updateLocationBanner(
                isGps ? 'High-Precision GPS Locked' : `Network Location: ${label}`,
                isGps ? `Accurate within ~${Math.round(accuracy)}m` : 'Click Enable GPS or Pick on Map to refine.',
                isGps ? 'fa-satellite' : 'fa-satellite-dish',
                isGps ? '#059669' : '#4f46e5'
            );

            MapModule.flyTo(lat, lon, isGps ? 16 : 14);
            if (panTo) showToast(`Location locked: ${label}`, 'success');
        };

        try {
            const res = await fetch(`${API_BASE}/api/locate-me`);
            if (res.ok) {
                const data = await res.json();
                if (data && data.success && !hasGps && (!userLocation || !userLocation.isGps)) {
                    applyLocation(data.latitude, data.longitude, 400, data.city || 'Your Area', false);
                }
            }
        } catch (e) {}

        if (navigator.geolocation) {
            navigator.geolocation.getCurrentPosition(
                (pos) => {
                    hasGps = true;
                    applyLocation(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy || 15, 'Exact GPS Position', true);
                },
                () => {
                    if (explicitUserClick) showToast('GPS permission not granted. Use Pick on Map.', 'info');
                },
                { enableHighAccuracy: true, timeout: explicitUserClick ? 10000 : 5000, maximumAge: 30000 }
            );
        }
    }

    function setUserLocationManual(lat, lon, label = 'Pinned Spot') {
        userLocation = { lat, lon, accuracy: 25, label, isGps: true, isManual: true };
        MapModule.setUserLocation(lat, lon, 25);
        const startInput = document.getElementById('routeStart');
        if (startInput) {
            startInput.value = 'My Pinned Location';
            startInput.dataset.lat = lat;
            startInput.dataset.lon = lon;
        }
        updateLocationBanner('Manual Location Pinned', `${lat.toFixed(4)}, ${lon.toFixed(4)}`, 'fa-location-dot', '#4f46e5');
        MapModule.flyTo(lat, lon, 15);
    }

    function updateLocationBanner(title, sub, iconClass = 'fa-satellite', color = '#4f46e5') {
        const titleEl = document.getElementById('locStatusTitle');
        const subEl = document.getElementById('locStatusSub');
        const iconEl = document.getElementById('locStatusIcon');
        if (titleEl) titleEl.textContent = title;
        if (subEl) subEl.textContent = sub;
        if (iconEl) {
            iconEl.className = `fa-solid ${iconClass}`;
            iconEl.style.color = color;
        }
    }

    function getUserLocation(callback) {
        if (userLocation) callback(userLocation);
        else {
            const center = MapModule.getCenter();
            callback({ lat: center.lat, lon: center.lng });
        }
    }

    function getUserCoords() {
        if (userLocation && userLocation.lat && userLocation.lon) {
            return { lat: userLocation.lat, lon: userLocation.lon };
        }
        return MapModule.getCenter ? MapModule.getCenter() : { lat: 12.9716, lng: 77.5946 };
    }

    function showToast(message, type = 'info') {
        const container = document.getElementById('toastContainer');
        if (!container) return;

        const toast = document.createElement('div');
        toast.className = `toast ${type}`;
        const icons = { success: 'fa-circle-check', error: 'fa-circle-xmark', info: 'fa-circle-info' };
        toast.innerHTML = `<i class="fa-solid ${icons[type] || icons.info}"></i><span>${message}</span>`;
        container.appendChild(toast);

        setTimeout(() => {
            toast.style.opacity = '0';
            toast.style.transition = 'opacity 0.4s ease';
            setTimeout(() => toast.remove(), 400);
        }, 3600);
    }

    return {
        init,
        switchTab,
        getAuthToken: () => authToken,
        getCurrentUser: () => currentUser,
        setCurrentUser,
        getPoints: () => (currentUser ? Number(currentUser.points || 0) : 0),
        addPoints: () => {},
        deductPoints: () => {},
        getUserLocation,
        getUserCoords,
        requestUserLocation,
        setUserLocationManual,
        setBackendStatus,
        showToast,
        getVehicleMode: () => vehicleMode,
        isVoiceAlertsEnabled: () => voiceAlertsEnabled,
        getAlertDistance: () => alertDistance
    };
})();

document.addEventListener('DOMContentLoaded', AppModule.init);