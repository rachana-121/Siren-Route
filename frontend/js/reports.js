/**
 * SirenRoute Reports & Community Module
 * Handles hazard reporting (live GPS camera capture only), Gemini AI vision verification,
 * community upvoting, rewards coupon redemption, and municipal civic analytics.
 */
const ReportsModule = (() => {
    // Deployed site: frontend and API share one origin, so no base URL is needed.
    // Local dev: if the page is not served by Flask on :5001 (e.g. file:// or Live Server), point at Flask.
    const IS_LOCAL_HOST = ['localhost', '127.0.0.1'].includes(window.location.hostname);
    const API_BASE = window.location.protocol === 'file:'
        ? 'http://127.0.0.1:5001'
        : (IS_LOCAL_HOST && window.location.port !== '5001'
            ? `${window.location.protocol}//${window.location.hostname}:5001`
            : '');

    // ---- GPS camera settings ----
    const MAX_GPS_ACCURACY_M = 500;       // capture is blocked until GPS accuracy is at least this good
    const GEOCODE_MIN_INTERVAL_MS = 8000; // throttle for reverse geocoding requests
    const GEOCODE_MIN_MOVE_M = 40;        // only re-geocode after moving this far

    let currentHazards = [];
    let currentRewards = [];

    // ---- GPS camera state ----
    let cameraStream = null;
    let geoWatchId = null;
    let clockTimer = null;
    let latestPosition = null;            // { lat, lon, accuracy, timestamp }
    let latestPlace = '';
    let lastGeocode = { time: 0, lat: null, lon: null };
    let capturedBlob = null;              // the live-captured, GPS-stamped photograph
    let capturedMeta = null;              // { latitude, longitude, accuracy, captured_at, place_name }
    let capturedPreviewUrl = null;
    let useHighAccuracy = true;           // falls back to network (Wi-Fi) location on laptops without GPS

    function init() {
        bindEvents();
        loadHazards();
        loadRewards();
        loadCivicStats();
    }

    function $(id) {
        return document.getElementById(id);
    }

    function bindEvents() {
        const form = $('hazardForm');
        if (form) form.addEventListener('submit', handleFormSubmit);

        // ---- GPS camera controls (no file upload exists anywhere) ----
        const startBtn = $('startCameraBtn');
        if (startBtn) startBtn.addEventListener('click', startCamera);

        const captureBtn = $('capturePhotoBtn');
        if (captureBtn) captureBtn.addEventListener('click', capturePhoto);

        const retakeBtn = $('retakePhotoBtn');
        if (retakeBtn) retakeBtn.addEventListener('click', () => {
            clearCapturedPhoto();
            startCamera();
        });

        const stopBtn = $('stopCameraBtn');
        if (stopBtn) stopBtn.addEventListener('click', () => {
            stopCamera();
            setCameraUi('idle');
            setStatus('Camera closed.', '');
        });

        const removeImgBtn = $('removeImageBtn');
        if (removeImgBtn) removeImgBtn.addEventListener('click', () => {
            clearCapturedPhoto();
            setCameraUi('idle');
            setStatus('Photograph removed. Open the camera to take a new one.', '');
        });

        // Switch off the camera when the user leaves the Report tab or hides the page
        document.querySelectorAll('.tab-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                if (btn.dataset.tab !== 'reportTab' && cameraStream) {
                    stopCamera();
                    setCameraUi('idle');
                    setStatus('Camera closed.', '');
                }
            });
        });
        document.addEventListener('visibilitychange', () => {
            if (document.hidden && cameraStream) {
                stopCamera();
                setCameraUi('idle');
                setStatus('Camera closed because the page was hidden.', '');
            }
        });
        window.addEventListener('beforeunload', stopCamera);

        const statusFilter = $('statusFilter');
        const severityFilter = $('severityFilter');
        if (statusFilter) statusFilter.addEventListener('change', loadHazards);
        if (severityFilter) severityFilter.addEventListener('change', loadHazards);

        const searchInput = $('hazardSearchInput');
        if (searchInput) searchInput.addEventListener('input', filterAndRenderHazards);

        // Civic Exports
        const exportGeoJsonBtn = $('exportGeoJsonBtn');
        if (exportGeoJsonBtn) {
            exportGeoJsonBtn.addEventListener('click', () => {
                window.open(`${API_BASE}/civic/export?format=geojson`, '_blank');
                AppModule.showToast('Exporting GeoJSON for GIS integration...', 'success');
            });
        }

        const exportCsvBtn = $('exportCsvBtn');
        if (exportCsvBtn) {
            exportCsvBtn.addEventListener('click', () => {
                window.open(`${API_BASE}/civic/export?format=csv`, '_blank');
                AppModule.showToast('Downloading CSV for municipal dispatch...', 'success');
            });
        }

        // Coupon Modal Close & Copy
        const closeModalBtn = $('closeCouponModalBtn');
        if (closeModalBtn) {
            closeModalBtn.addEventListener('click', () => {
                $('couponModal').style.display = 'none';
            });
        }

        const copyCodeBtn = $('copyCodeBtn');
        if (copyCodeBtn) {
            copyCodeBtn.addEventListener('click', () => {
                const code = $('modalDiscountCode').textContent;
                navigator.clipboard.writeText(code);
                AppModule.showToast(`Promo Code ${code} copied to clipboard!`, 'success');
            });
        }
    }

    // =====================================================
    // GPS CAMERA
    // =====================================================

    function setStatus(message, type) {
        const el = $('cameraStatus');
        if (!el) return;
        el.textContent = message;
        el.className = 'camera-status' + (type ? ` ${type}` : '');
    }

    /** state: 'idle' | 'live' | 'captured' */
    function setCameraUi(state) {
        const show = (id, visible, display = 'flex') => {
            const el = $(id);
            if (el) el.style.display = visible ? display : 'none';
        };

        show('cameraPreviewContainer', state === 'live', 'block');
        show('dropzonePreview', state === 'captured', 'block');
        show('dropzoneContent', state === 'idle', 'flex');
        show('captureMetadata', state === 'captured', 'block');

        show('startCameraBtn', state === 'idle', 'inline-flex');
        show('capturePhotoBtn', state === 'live', 'inline-flex');
        show('stopCameraBtn', state === 'live', 'inline-flex');
        show('retakePhotoBtn', state === 'captured', 'inline-flex');
    }

    async function startCamera() {
        if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            setStatus('Camera is only available on HTTPS or localhost. Please open the site securely.', 'error');
            AppModule.showToast('Camera needs HTTPS or localhost.', 'error');
            return;
        }
        if (!navigator.geolocation) {
            setStatus('This device does not support GPS location.', 'error');
            return;
        }

        clearCapturedPhoto();
        setStatus('Requesting camera access...', 'warning');

        try {
            cameraStream = await navigator.mediaDevices.getUserMedia({
                video: {
                    facingMode: { ideal: 'environment' },
                    width: { ideal: 1280 },
                    height: { ideal: 720 }
                },
                audio: false
            });
        } catch (err) {
            console.error('Camera error:', err);
            cameraStream = null;
            const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
            setStatus(
                denied ? 'Camera permission denied. Allow camera access to report a hazard.'
                       : 'Could not open the camera on this device.',
                'error'
            );
            AppModule.showToast('Could not open the camera.', 'error');
            return;
        }

        const video = $('hazardCameraVideo');
        video.srcObject = cameraStream;
        try { await video.play(); } catch (e) { /* autoplay will start it */ }

        setCameraUi('live');
        const captureBtn = $('capturePhotoBtn');
        if (captureBtn) captureBtn.disabled = true;

        resetOverlay();
        startClock();
        useHighAccuracy = true;
        startGpsWatch();
        setStatus('Camera ready. Waiting for GPS location...', 'warning');
    }

    function stopCamera() {
        if (cameraStream) {
            cameraStream.getTracks().forEach(t => t.stop());
            cameraStream = null;
        }
        const video = $('hazardCameraVideo');
        if (video) video.srcObject = null;

        if (geoWatchId !== null) {
            navigator.geolocation.clearWatch(geoWatchId);
            geoWatchId = null;
        }
        if (clockTimer) {
            clearInterval(clockTimer);
            clockTimer = null;
        }
        latestPosition = null;
        latestPlace = '';
        lastGeocode = { time: 0, lat: null, lon: null };
    }

    function resetOverlay() {
        const place = $('overlayPlace');
        const coords = $('overlayCoords');
        if (place) place.textContent = 'Locating...';
        if (coords) coords.textContent = 'Lat: -- | Lon: --';
        updateClock();
    }

    function startClock() {
        updateClock();
        if (clockTimer) clearInterval(clockTimer);
        clockTimer = setInterval(updateClock, 1000);
    }

    function formatCaptureDate(d) {
        return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
    }

    function formatCaptureTime(d) {
        return d.toLocaleTimeString('en-IN', {
            hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true, timeZoneName: 'short'
        });
    }

    function updateClock() {
        const el = $('overlayDateTime');
        if (!el) return;
        const now = new Date();
        el.textContent = `${formatCaptureDate(now)}  ${formatCaptureTime(now)}`;
    }

    function startGpsWatch() {
        if (geoWatchId !== null) navigator.geolocation.clearWatch(geoWatchId);

        geoWatchId = navigator.geolocation.watchPosition(
            onGpsPosition,
            onGpsError,
            { enableHighAccuracy: useHighAccuracy, maximumAge: 0, timeout: useHighAccuracy ? 15000 : 30000 }
        );
    }

    function onGpsPosition(pos) {
        latestPosition = {
            lat: pos.coords.latitude,
            lon: pos.coords.longitude,
            accuracy: pos.coords.accuracy,
            timestamp: pos.timestamp
        };

        const coords = $('overlayCoords');
        if (coords) {
            coords.textContent =
                `Lat: ${latestPosition.lat.toFixed(6)} | Lon: ${latestPosition.lon.toFixed(6)} | ±${Math.round(latestPosition.accuracy)} m`;
        }

        const captureBtn = $('capturePhotoBtn');
        const accurateEnough = latestPosition.accuracy <= MAX_GPS_ACCURACY_M;
        if (captureBtn && cameraStream) captureBtn.disabled = !accurateEnough;

        if (accurateEnough) {
            setStatus(`GPS locked (±${Math.round(latestPosition.accuracy)} m). Ready to capture.`, 'success');
        } else {
            setStatus(`Waiting for a better GPS fix (currently ±${Math.round(latestPosition.accuracy)} m)...`, 'warning');
        }

        maybeReverseGeocode();
    }

    function onGpsError(err) {
        console.warn('GPS error:', err);
        const captureBtn = $('capturePhotoBtn');
        if (captureBtn) captureBtn.disabled = true;

        // Laptops have no GPS chip: retry once using network (Wi-Fi) location
        if ((err.code === 2 || err.code === 3) && useHighAccuracy && cameraStream) {
            useHighAccuracy = false;
            setStatus('No GPS chip detected. Switching to network location...', 'warning');
            startGpsWatch();
            return;
        }

        if (err.code === 1) {
            setStatus('Location permission denied. GPS is required to take a hazard photo.', 'error');
        } else if (err.code === 2) {
            setStatus('GPS position unavailable. Move to an open area and try again.', 'error');
        } else {
            setStatus('GPS timed out. Waiting for a signal...', 'warning');
        }
    }

    function distanceMeters(lat1, lon1, lat2, lon2) {
        const R = 6371000;
        const toRad = d => d * Math.PI / 180;
        const dLat = toRad(lat2 - lat1);
        const dLon = toRad(lon2 - lon1);
        const a = Math.sin(dLat / 2) ** 2 +
                  Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
        return 2 * R * Math.asin(Math.sqrt(a));
    }

    async function maybeReverseGeocode() {
        if (!latestPosition) return;

        const now = Date.now();
        const { lat, lon } = latestPosition;
        const moved = lastGeocode.lat === null
            ? Infinity
            : distanceMeters(lastGeocode.lat, lastGeocode.lon, lat, lon);

        if (now - lastGeocode.time < GEOCODE_MIN_INTERVAL_MS) return;
        if (latestPlace && moved < GEOCODE_MIN_MOVE_M) return;

        lastGeocode = { time: now, lat, lon };

        try {
            const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&addressdetails=0` +
                        `&accept-language=en&lat=${lat}&lon=${lon}`;
            const res = await fetch(url, { headers: { 'Accept': 'application/json' } });
            if (!res.ok) throw new Error(`Geocoder HTTP ${res.status}`);
            const data = await res.json();
            if (data && data.display_name) {
                latestPlace = data.display_name;
                const placeEl = $('overlayPlace');
                if (placeEl && cameraStream) placeEl.textContent = latestPlace;
            }
        } catch (err) {
            console.warn('Reverse geocoding failed:', err);
            if (!latestPlace) {
                const placeEl = $('overlayPlace');
                if (placeEl) placeEl.textContent = 'Place name unavailable';
            }
        }
    }

    /** Split text into at most maxLines lines that fit maxWidth (adds an ellipsis if cut). */
    function wrapText(ctx, text, maxWidth, maxLines) {
        const words = text.split(/\s+/);
        const lines = [];
        let line = '';

        for (const word of words) {
            const test = line ? `${line} ${word}` : word;
            if (ctx.measureText(test).width <= maxWidth || !line) {
                line = test;
            } else {
                lines.push(line);
                line = word;
            }
        }
        if (line) lines.push(line);

        if (lines.length > maxLines) {
            const kept = lines.slice(0, maxLines);
            let last = kept[maxLines - 1];
            while (last.length > 1 && ctx.measureText(`${last}…`).width > maxWidth) {
                last = last.slice(0, -1);
            }
            kept[maxLines - 1] = `${last}…`;
            return kept;
        }
        return lines;
    }

    function capturePhoto() {
        const video = $('hazardCameraVideo');
        const canvas = $('hazardCameraCanvas');

        if (!cameraStream || !video || !video.videoWidth) {
            AppModule.showToast('Camera is not ready yet.', 'error');
            return;
        }
        if (!latestPosition) {
            AppModule.showToast('Waiting for GPS location. Please try again in a moment.', 'error');
            return;
        }
        // Note: the fix always comes from the live watch started when the camera opened,
        // so it is current for this session. (Laptop network fixes carry old timestamps.)
        if (latestPosition.accuracy > MAX_GPS_ACCURACY_M) {
            AppModule.showToast('GPS accuracy is too low to capture.', 'error');
            return;
        }

        const capturedAt = new Date();
        const position = { ...latestPosition };
        const place = latestPlace || '';

        const w = video.videoWidth;
        const h = video.videoHeight;
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');

        // 1. The live camera frame
        ctx.drawImage(video, 0, 0, w, h);

        // 2. Burn the GPS / time stamp into the photograph itself
        const pad = Math.round(w * 0.025);
        const fontSize = Math.max(14, Math.round(w * 0.021));
        const lineHeight = Math.round(fontSize * 1.4);
        ctx.font = `600 ${fontSize}px "JetBrains Mono", "Courier New", monospace`;
        ctx.textBaseline = 'top';

        const placeText = place || 'Place name unavailable';
        const placeLines = wrapText(ctx, placeText, w - pad * 2, 2);
        const coordLine = `Lat ${position.lat.toFixed(6)}  Lon ${position.lon.toFixed(6)}  ±${Math.round(position.accuracy)} m`;
        const timeLine = `${formatCaptureDate(capturedAt)}  ${formatCaptureTime(capturedAt)}`;

        const textLines = [
            ...placeLines.map(t => ({ t, color: '#ffffff' })),
            { t: coordLine, color: '#67e8f9' },
            { t: timeLine, color: '#fcd34d' }
        ];

        const barHeight = pad + textLines.length * lineHeight + Math.round(pad * 0.6);
        const barTop = h - barHeight;

        ctx.fillStyle = 'rgba(0, 0, 0, 0.62)';
        ctx.fillRect(0, barTop, w, barHeight);

        textLines.forEach((line, i) => {
            ctx.fillStyle = line.color;
            ctx.fillText(line.t, pad, barTop + Math.round(pad * 0.6) + i * lineHeight);
        });

        // Small brand tag, top-left
        const tagSize = Math.max(12, Math.round(fontSize * 0.85));
        ctx.font = `700 ${tagSize}px "Plus Jakarta Sans", Arial, sans-serif`;
        const tag = 'SirenRoute GPS Camera';
        const tagW = ctx.measureText(tag).width + pad;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
        ctx.fillRect(pad, pad, tagW, tagSize + pad * 0.7);
        ctx.fillStyle = '#ffffff';
        ctx.fillText(tag, pad + pad / 2, pad + pad * 0.35);

        canvas.toBlob((blob) => {
            if (!blob) {
                AppModule.showToast('Could not create the photograph. Please try again.', 'error');
                return;
            }

            capturedBlob = blob;
            capturedMeta = {
                latitude: position.lat,
                longitude: position.lon,
                accuracy: position.accuracy,
                captured_at: capturedAt.toISOString(),
                place_name: place
            };

            if (capturedPreviewUrl) URL.revokeObjectURL(capturedPreviewUrl);
            capturedPreviewUrl = URL.createObjectURL(blob);
            $('imagePreviewImg').src = capturedPreviewUrl;

            // Coordinates are auto-filled from the capture (the fields are read-only)
            $('hazardLat').value = position.lat.toFixed(6);
            $('hazardLon').value = position.lon.toFixed(6);

            $('capturePlace').textContent = place || 'Place name unavailable';
            $('captureLatitude').textContent = position.lat.toFixed(6);
            $('captureLongitude').textContent = position.lon.toFixed(6);
            $('captureAccuracy').textContent = `±${Math.round(position.accuracy)} m`;
            $('captureDate').textContent = formatCaptureDate(capturedAt);
            $('captureTime').textContent = formatCaptureTime(capturedAt);

            stopCamera();
            setCameraUi('captured');
            setStatus('Photograph captured with GPS location and time.', 'success');
            AppModule.showToast('Photograph captured with location & time 📸', 'success');
        }, 'image/jpeg', 0.9);
    }

    function clearCapturedPhoto() {
        capturedBlob = null;
        capturedMeta = null;
        if (capturedPreviewUrl) {
            URL.revokeObjectURL(capturedPreviewUrl);
            capturedPreviewUrl = null;
        }
        const img = $('imagePreviewImg');
        if (img) img.removeAttribute('src');

        const lat = $('hazardLat');
        const lon = $('hazardLon');
        if (lat) lat.value = '';
        if (lon) lon.value = '';
    }

    // =====================================================
    // HAZARDS
    // =====================================================

    async function loadHazards() {
        const status = $('statusFilter')?.value || 'all';
        const severity = $('severityFilter')?.value || 'all';

        let url = `${API_BASE}/hazards?status=${status}`;
        if (severity !== 'all') url += `&severity=${severity}`;

        try {
            const res = await fetch(url);
            if (!res.ok) throw new Error(`HTTP error: ${res.status}`);
            const data = await res.json();
            currentHazards = data.hazards || [];

            // Update Counts in Navbar and Tabs
            const activeCount = currentHazards.filter(h => h.status !== 'rejected' && !h.resolved).length;
            const tabCountEl = $('tabHazardsCount');
            if (tabCountEl) tabCountEl.textContent = currentHazards.length;
            const navCountEl = $('navActiveHazardsCount');
            if (navCountEl) navCountEl.textContent = activeCount;

            filterAndRenderHazards();
            MapModule.renderHazards(currentHazards);
            loadCivicStats();
        } catch (err) {
            console.error('Failed to load hazards:', err);
            AppModule.setBackendStatus(false);
        }
    }

    function filterAndRenderHazards() {
        const searchInput = $('hazardSearchInput');
        const query = searchInput ? searchInput.value.trim().toLowerCase() : '';

        let list = currentHazards;
        if (query) {
            list = currentHazards.filter(h => {
                const desc = (h.description || '').toLowerCase();
                const type = (h.hazard_type || '').toLowerCase();
                const formatted = formatHazardType(h.hazard_type).toLowerCase();
                return desc.includes(query) || type.includes(query) || formatted.includes(query);
            });
        }
        renderHazardCards(list);
    }

    function renderHazardCards(hazards) {
        const container = $('hazardsListContainer');
        if (!container) return;

        if (hazards.length === 0) {
            container.innerHTML = `
                <div style="text-align: center; color: #64748b; padding: 40px 10px;">
                    <i class="fa-solid fa-shield-cat" style="font-size: 2.2rem; margin-bottom: 10px; color: #3b82f6;"></i>
                    <p style="font-size: 0.9rem; font-weight: 600;">No road hazards match this filter.</p>
                    <span style="font-size: 0.75rem; color: #64748b;">Community routes in this zone are clear.</span>
                </div>
            `;
            return;
        }

        container.innerHTML = hazards.map(h => {
            const hasImg = !!h.image_url;
            const imgHtml = hasImg 
                ? `<img src="${API_BASE}${h.image_url}" class="hazard-thumbnail" alt="Hazard photo" onerror="this.style.display='none'">` 
                : '';

            const aiBadge = h.ai_verified ? `
                <span class="badge verified" title="${h.ai_analysis || 'AI Verified'}">
                    <i class="fa-solid fa-brain"></i> AI Verified (${Math.round((h.ai_confidence || 0.85) * 100)}%)
                </span>
            ` : '';

            const staleBadge = h.is_stale ? `
                <span class="badge" style="background: rgba(148, 163, 184, 0.15); color: #94a3b8;" title="Report unconfirmed over 48h">
                    <i class="fa-regular fa-hourglass-half"></i> Stale
                </span>
            ` : '';

            const resolvedBadge = h.resolved ? `
                <span class="badge" style="background: rgba(16, 185, 129, 0.15); color: #10b981;">
                    <i class="fa-solid fa-wrench"></i> Repaired
                </span>
            ` : '';

            return `
                <div class="hazard-card" id="card-hazard-${h.id}">
                    <div class="hazard-card-top">
                        <div class="hazard-type-tag">
                            <span>${getHazardIcon(h.hazard_type)}</span>
                            <span>${formatHazardType(h.hazard_type)}</span>
                        </div>
                        <div style="display:flex; gap: 4px; flex-wrap: wrap;">
                            <span class="badge ${h.severity}">${h.severity}</span>
                            ${aiBadge}
                            ${staleBadge}
                            ${resolvedBadge}
                        </div>
                    </div>

                    <p class="hazard-desc">${escapeHtml(h.description)}</p>
                    ${imgHtml}

                    <div class="hazard-card-footer">
                        <div style="display: flex; align-items: center; gap: 10px;">
                            <span><i class="fa-regular fa-clock"></i> ${formatDate(h.created_at)}</span>
                            <!-- Community Upvote / Downvote -->
                            <div style="display: inline-flex; align-items: center; gap: 4px; background: rgba(255,255,255,0.04); padding: 2px 6px; border-radius: 10px;">
                                <button type="button" class="btn-card-action" style="padding: 1px 4px; border: none;" title="Confirm Hazard" onclick="ReportsModule.voteHazard(${h.id}, 'up')">
                                    <i class="fa-solid fa-thumbs-up" style="color: #10b981;"></i>
                                </button>
                                <span style="font-weight: 700; font-size: 0.75rem; color: #cbd5e1;">${(h.upvotes || 0) - (h.downvotes || 0)}</span>
                                <button type="button" class="btn-card-action" style="padding: 1px 4px; border: none;" title="Downvote / Report Resolved" onclick="ReportsModule.voteHazard(${h.id}, 'down')">
                                    <i class="fa-solid fa-thumbs-down" style="color: #ef4444;"></i>
                                </button>
                            </div>
                        </div>

                        <div class="hazard-actions">
                            <button class="btn-card-action" onclick="MapModule.flyTo(${h.latitude}, ${h.longitude})">
                                <i class="fa-solid fa-location-crosshairs"></i> Map
                            </button>
                            ${!h.resolved ? `
                                <button class="btn-card-action" style="color: #10b981;" title="Mark as Repaired by Civic Authorities" onclick="ReportsModule.resolveHazard(${h.id})">
                                    <i class="fa-solid fa-wrench"></i> Resolve
                                </button>
                            ` : ''}
                            <button class="btn-card-action btn-del" onclick="ReportsModule.deleteHazard(${h.id})">
                                <i class="fa-solid fa-trash"></i>
                            </button>
                        </div>
                    </div>
                </div>
            `;
        }).join('');
    }

    async function handleFormSubmit(e) {
        e.preventDefault();

        // A live-captured, GPS-stamped photograph is mandatory
        if (!capturedBlob || !capturedMeta) {
            AppModule.showToast('Take a live photograph with the GPS camera before submitting.', 'error');
            setStatus('A live camera photograph is required to submit a hazard.', 'error');
            return;
        }

        const submitBtn = $('submitHazardBtn');
        submitBtn.disabled = true;
        submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Submitting & Awarding Points...';

        const hazardType = $('hazardType').value;
        const severity = document.querySelector('input[name="severity"]:checked')?.value || 'medium';
        const description = $('hazardDescription').value.trim();
        const lat = capturedMeta.latitude;
        const lon = capturedMeta.longitude;

        let createdHazardId = null;

        try {
            // 1. Submit Hazard Report (with Geofenced duplicate rejection in backend)
            const res = await fetch(`${API_BASE}/hazards`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    hazard_type: hazardType,
                    severity: severity,
                    description: description,
                    latitude: lat,
                    longitude: lon
                })
            });

            if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData.error || 'Failed to create hazard');
            }

            const hazardData = await res.json();
            createdHazardId = hazardData.id;
            const wasMerged = !!hazardData.merged; // matched an existing nearby report

            // 2. Upload the live-captured photograph + capture metadata for Gemini AI Vision
            submitBtn.innerHTML = '<i class="fa-solid fa-brain fa-spin"></i> Gemini AI Analyzing...';
            const formData = new FormData();
            formData.append('image', capturedBlob, `hazard_${Date.now()}.jpg`);
            formData.append('capture_source', 'live_camera');
            formData.append('latitude', String(capturedMeta.latitude));
            formData.append('longitude', String(capturedMeta.longitude));
            formData.append('accuracy', String(capturedMeta.accuracy));
            formData.append('captured_at', capturedMeta.captured_at);
            formData.append('place_name', capturedMeta.place_name || '');

            const uploadRes = await fetch(`${API_BASE}/hazards/${createdHazardId}/image`, {
                method: 'POST',
                body: formData
            });

            if (!uploadRes.ok) {
                const upErr = await uploadRes.json().catch(() => ({}));
                // Roll back the hazard so no report exists without verified photo evidence
                if (!wasMerged) {
                    await fetch(`${API_BASE}/hazards/${createdHazardId}`, { method: 'DELETE' }).catch(() => {});
                }
                createdHazardId = null;
                throw new Error(upErr.error || 'Photograph was rejected by the server.');
            }

            const uploadData = await uploadRes.json();
            if (uploadData.ai_result) showAiVerificationCard(uploadData.ai_result);

            // Award Eco-Points
            AppModule.addPoints(50);
            AppModule.showToast('Hazard reported! +50 Eco-Points added to your balance 🎉', 'success');

            // Reset form
            $('hazardDescription').value = '';
            clearCapturedPhoto();
            setCameraUi('idle');
            setStatus('Camera not started.', '');

            await loadHazards();
            MapModule.flyTo(lat, lon, 16);
        } catch (err) {
            console.error('Error submitting hazard:', err);
            AppModule.showToast(err.message, 'error');
        } finally {
            submitBtn.disabled = false;
            submitBtn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Submit & Verify Hazard (+50 PTS)';
        }
    }

    function showAiVerificationCard(aiResult) {
        const card = $('aiVerificationCard');
        const text = $('aiAnalysisBody');
        if (!card || !text) return;

        const isVerified = aiResult.verified;
        const confidence = Math.round((aiResult.confidence || 0.88) * 100);

        text.innerHTML = `
            <div><strong>Status:</strong> ${isVerified ? '✅ Verified Road Hazard' : '⚠️ Flagged for Manual Review'} (${confidence}% confidence)</div>
            <div style="margin-top: 4px; color: #cbd5e1;">${escapeHtml(aiResult.analysis || 'Visual confirmation completed.')}</div>
            <div style="margin-top: 4px; font-size: 0.72rem; color: #c084fc;">Model: ${escapeHtml(aiResult.ai_provider || 'Google Gemini 3.5 Flash')}</div>
        `;
        card.style.display = 'block';
    }

    async function voteHazard(id, type) {
        try {
            const res = await fetch(`${API_BASE}/hazards/${id}/vote`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ vote: type })
            });
            if (!res.ok) throw new Error('Vote failed');
            AppModule.showToast(type === 'up' ? 'Hazard report confirmed 👍' : 'Vote recorded', 'info');
            loadHazards();
        } catch (err) {
            AppModule.showToast(err.message, 'error');
        }
    }

    async function resolveHazard(id) {
        try {
            const res = await fetch(`${API_BASE}/hazards/${id}/resolve`, { method: 'POST' });
            if (!res.ok) throw new Error('Could not resolve hazard');
            AppModule.showToast('Hazard marked as resolved by civic road maintenance', 'success');
            loadHazards();
        } catch (err) {
            AppModule.showToast(err.message, 'error');
        }
    }

    async function deleteHazard(id) {
        if (!confirm('Are you sure you want to delete this hazard?')) return;
        try {
            const res = await fetch(`${API_BASE}/hazards/${id}`, { method: 'DELETE' });
            if (!res.ok) throw new Error('Delete failed');
            AppModule.showToast('Hazard deleted', 'info');
            loadHazards();
        } catch (err) {
            AppModule.showToast(err.message, 'error');
        }
    }

    // REWARDS & COUPONS
    async function loadRewards() {
        const container = $('couponsGridContainer');
        if (!container) return;

        try {
            const res = await fetch(`${API_BASE}/rewards`);
            if (!res.ok) return;
            const data = await res.json();
            currentRewards = data.rewards || [];

            container.innerHTML = currentRewards.map(r => `
                <div class="coupon-card">
                    <div class="coupon-left">
                        <div class="coupon-icon-box">
                            <i class="fa-solid ${r.badge_icon || 'fa-gift'}"></i>
                        </div>
                        <div class="coupon-info">
                            <h4>${escapeHtml(r.title)}</h4>
                            <span class="coupon-partner">${escapeHtml(r.partner)} • ${escapeHtml(r.category)}</span>
                            <p class="coupon-desc">${escapeHtml(r.description)}</p>
                        </div>
                    </div>
                    <div class="coupon-right">
                        <span class="points-cost-tag">${r.points_cost} PTS</span>
                        <button type="button" class="btn-redeem" onclick="ReportsModule.redeemCoupon(${r.id}, ${r.points_cost})">
                            Redeem
                        </button>
                    </div>
                </div>
            `).join('');
        } catch (err) {
            console.warn('Could not load rewards catalog:', err);
        }
    }

    async function redeemCoupon(rewardId, pointsCost) {
        const userPoints = AppModule.getPoints();
        if (userPoints < pointsCost) {
            AppModule.showToast(`Not enough points! You have ${userPoints} PTS, need ${pointsCost} PTS. Report more hazards to earn points!`, 'error');
            return;
        }

        try {
            const res = await fetch(`${API_BASE}/rewards/${rewardId}/redeem`, { method: 'POST' });
            if (!res.ok) throw new Error('Redemption error');
            const data = await res.json();

            // Deduct points locally
            AppModule.deductPoints(pointsCost);

            // Open Modal
            const modal = $('couponModal');
            $('modalCouponTitle').textContent = data.reward.title;
            $('modalCouponPartner').textContent = `Partner: ${data.reward.partner}`;
            $('modalCouponDesc').textContent = data.reward.description;
            $('modalDiscountCode').textContent = data.discount_code;
            modal.style.display = 'flex';

            AppModule.showToast('Coupon unlocked successfully! Show code at checkout.', 'success');
        } catch (err) {
            AppModule.showToast(err.message, 'error');
        }
    }

    // CIVIC STATS
    async function loadCivicStats() {
        try {
            const res = await fetch(`${API_BASE}/civic/stats`);
            if (!res.ok) return;
            const data = await res.json();

            $('civicTotalHazards').textContent = data.total_hazards || 0;
            $('civicUrgentCount').textContent = data.urgent_critical || 0;
            $('civicVerifyRate').textContent = `${data.verification_rate || 0}%`;
            $('civicResolvedCount').textContent = data.resolved_count || 0;

            const breakdownEl = $('civicTypeBreakdown');
            if (breakdownEl && data.type_breakdown) {
                breakdownEl.innerHTML = Object.entries(data.type_breakdown).map(([type, count]) => `
                    <div class="breakdown-item">
                        <span>${getHazardIcon(type)} ${formatHazardType(type)}</span>
                        <strong>${count} reported</strong>
                    </div>
                `).join('');
            }
        } catch (e) {
            console.warn('Could not load civic stats:', e);
        }
    }

    function getHazardIcon(type) {
        const icons = {
            pothole: '🕳️',
            accident: '💥',
            flooding: '🌊',
            road_damage: '🚧',
            debris: '🌲',
            closure: '⛔',
            other: '⚠️'
        };
        return icons[type] || '⚠️';
    }

    function formatHazardType(type) {
        return (type || 'Hazard').replace('_', ' ').replace(/\b\w/g, c => c.toUpperCase());
    }

    function formatDate(dateStr) {
        if (!dateStr) return 'Just now';
        try {
            const d = new Date(dateStr);
            return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        } catch {
            return dateStr;
        }
    }

    function escapeHtml(str) {
        if (!str) return '';
        return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    return {
        API_BASE,
        init,
        loadHazards,
        loadRewards,
        redeemCoupon,
        voteHazard,
        resolveHazard,
        deleteHazard,
        stopCamera,
        getHazards: () => currentHazards
    };
})();