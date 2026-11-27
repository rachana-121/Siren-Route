/**
 * SirenRoute Reports, Live GPS Camera Capture, AI Vision Verification & Rewards Module
 */
const ReportsModule = (() => {
    const API_BASE = window.location.origin.startsWith('http')
        ? window.location.origin
        : 'http://localhost:5001';

    let allHazards = [];
    let selectedHazardFile = null;
    let cameraStream = null;
    let gpsWatchId = null;
    let clockIntervalId = null;
    let lastKnownPosition = null;
    let lastPlaceName = 'Locating place...';
    let lastGeocodedCoords = null;
    let isGeocoding = false;

    const couponsCatalog = [
        {
            id: 'bk_free_meal',
            title: 'Free Meal Upgrade',
            partner: 'Burger King',
            category: 'Food & Beverage',
            pointsCost: 60,
            icon: 'fa-burger',
            code: 'SIRENBK60',
            description: 'Complimentary King Fries and Coke upgrade with any burger combo.'
        },
        {
            id: 'ccd_coffee',
            title: 'Free Artisanal Brew',
            partner: 'Café Coffee Day',
            category: 'Food & Beverage',
            pointsCost: 75,
            icon: 'fa-mug-hot',
            code: 'SIRENBREW75',
            description: 'Redeem for 1 regular cappuccino or iced brew at any participating outlet.'
        },
        {
            id: 'decathlon_gear',
            title: '20% Off Safety Helmets',
            partner: 'Decathlon Sports',
            category: 'Retail & Gear',
            pointsCost: 100,
            icon: 'fa-helmet-safety',
            code: 'SAFESIREN20',
            description: 'Flat 20% discount on Btwin cycling and two-wheeler protective headgear.'
        },
        {
            id: 'hp_fuel',
            title: '₹150 Fuel Cashback',
            partner: 'HPCL Mobility',
            category: 'Fuel & Transport',
            pointsCost: 150,
            icon: 'fa-gas-pump',
            code: 'SIRENFUEL150',
            description: 'Instant ₹150 cashback on fuel refills above ₹500 via HP Pay app.'
        },
        {
            id: 'rapido_ride',
            title: 'Free Commute Pass (2 Rides)',
            partner: 'Rapido Bike Taxi',
            category: 'Mobility',
            pointsCost: 200,
            icon: 'fa-motorcycle',
            code: 'SIRENRIDE2',
            description: 'Zero-fare commuter passes up to ₹100 per ride for safer city travel.'
        }
    ];

    function init() {
        bindFormEvents();
        bindFilterEvents();
        bindExportEvents();
        renderCouponsCatalog();
        loadHazards();
    }

    function bindFormEvents() {
        const form = document.getElementById('hazardForm');
        if (form) form.addEventListener('submit', handleReportSubmit);

        const startCameraBtn = document.getElementById('startCameraBtn');
        const capturePhotoBtn = document.getElementById('capturePhotoBtn');
        const retakePhotoBtn = document.getElementById('retakePhotoBtn');
        const stopCameraBtn = document.getElementById('stopCameraBtn');
        const removeImgBtn = document.getElementById('removeImageBtn');

        if (startCameraBtn) {
            startCameraBtn.addEventListener('click', startGpsCamera);
        }

        if (capturePhotoBtn) {
            capturePhotoBtn.addEventListener('click', captureGpsPhoto);
        }

        if (retakePhotoBtn) {
            retakePhotoBtn.addEventListener('click', () => {
                clearCapturedPhoto();
                startGpsCamera();
            });
        }

        if (stopCameraBtn) {
            stopCameraBtn.addEventListener('click', () => {
                stopGpsCamera();
                setCameraStatus('Camera closed.', 'neutral');
            });
        }

        if (removeImgBtn) {
            removeImgBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                clearCapturedPhoto();
                setCameraStatus('Photograph removed. Open the camera to take a new one.', 'neutral');
            });
        }

        const closeModalBtn = document.getElementById('closeCouponModalBtn');
        const modal = document.getElementById('couponModal');
        if (closeModalBtn && modal) {
            closeModalBtn.addEventListener('click', () => { modal.style.display = 'none'; });
            modal.addEventListener('click', (e) => { if (e.target === modal) modal.style.display = 'none'; });
        }

        const copyBtn = document.getElementById('copyCodeBtn');
        if (copyBtn) {
            copyBtn.addEventListener('click', () => {
                const code = document.getElementById('modalDiscountCode').textContent;
                navigator.clipboard.writeText(code);
                AppModule.showToast(`Copied promo code: ${code}`, 'success');
            });
        }
    }

    /* =====================================================
       LIVE GPS CAMERA & TIMESTAMP WATERMARKING
       ===================================================== */
    async function startGpsCamera() {
        const video = document.getElementById('hazardCameraVideo');
        const previewContainer = document.getElementById('cameraPreviewContainer');
        const placeholder = document.getElementById('dropzoneContent');
        const capturedPreview = document.getElementById('dropzonePreview');
        const startBtn = document.getElementById('startCameraBtn');
        const captureBtn = document.getElementById('capturePhotoBtn');
        const retakeBtn = document.getElementById('retakePhotoBtn');
        const stopBtn = document.getElementById('stopCameraBtn');

        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            setCameraStatus('Camera access is not supported in this browser.', 'error');
            AppModule.showToast('Camera access is not supported in this browser.', 'error');
            return;
        }

        if (!navigator.geolocation) {
            setCameraStatus('GPS location is not supported in this browser.', 'error');
            AppModule.showToast('GPS location is required to capture hazard evidence.', 'error');
            return;
        }

        stopGpsCamera();
        setCameraStatus('Requesting camera and GPS permissions...', 'warning');

        try {
            cameraStream = await navigator.mediaDevices.getUserMedia({
                video: {
                    facingMode: { ideal: 'environment' },
                    width: { ideal: 1280 },
                    height: { ideal: 720 }
                },
                audio: false
            });

            if (video) {
                video.srcObject = cameraStream;
                await video.play();
            }

            if (placeholder) placeholder.style.display = 'none';
            if (capturedPreview) capturedPreview.style.display = 'none';
            if (previewContainer) previewContainer.style.display = 'block';

            if (startBtn) startBtn.style.display = 'none';
            if (retakeBtn) retakeBtn.style.display = 'none';
            if (captureBtn) {
                captureBtn.style.display = 'block';
                captureBtn.disabled = !lastKnownPosition;
            }
            if (stopBtn) stopBtn.style.display = 'block';

            startGpsTracking();
            startLiveOverlayClock();
        } catch (err) {
            console.error('Camera permission/stream error:', err);
            stopGpsCamera();
            let msg = 'Unable to open camera. Please allow camera access.';
            if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
                msg = 'Camera permission denied. Allow camera access in browser settings and try again.';
            } else if (err && err.name === 'NotFoundError') {
                msg = 'No camera device was found on this device.';
            }
            setCameraStatus(msg, 'error');
            AppModule.showToast(msg, 'error');
        }
    }

    function startGpsTracking() {
        const captureBtn = document.getElementById('capturePhotoBtn');

        if (lastKnownPosition) {
            updateLiveOverlay();
            if (captureBtn) captureBtn.disabled = false;
            setCameraStatus(
                `Camera and GPS ready (±${Math.round(lastKnownPosition.accuracy)}m). Point at the hazard and capture.`,
                'ready'
            );
        } else {
            setCameraStatus('Camera active. Waiting for GPS satellite lock...', 'warning');
        }

        const onPositionSuccess = (pos) => {
            lastKnownPosition = {
                latitude: pos.coords.latitude,
                longitude: pos.coords.longitude,
                accuracy: pos.coords.accuracy
            };

            const latInput = document.getElementById('hazardLat');
            const lonInput = document.getElementById('hazardLon');
            if (latInput) latInput.value = lastKnownPosition.latitude.toFixed(6);
            if (lonInput) lonInput.value = lastKnownPosition.longitude.toFixed(6);

            if (captureBtn) captureBtn.disabled = false;

            setCameraStatus(
                `Camera and GPS ready (±${Math.round(lastKnownPosition.accuracy)}m). Point at the hazard and capture.`,
                'ready'
            );

            updateLiveOverlay();
            maybeReverseGeocode(lastKnownPosition.latitude, lastKnownPosition.longitude);
        };

        const onPositionError = (err) => {
            console.warn('GPS watch error:', err);
            if (!lastKnownPosition) {
                if (captureBtn) captureBtn.disabled = true;
                let msg = 'Waiting for GPS permission or signal...';
                if (err && err.code === 1) {
                    msg = 'Location permission denied. Enable location access to capture GPS evidence.';
                }
                setCameraStatus(msg, 'error');
            }
        };

        gpsWatchId = navigator.geolocation.watchPosition(
            onPositionSuccess,
            onPositionError,
            { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
        );
    }

    function startLiveOverlayClock() {
        stopLiveOverlayClock();
        updateLiveOverlay();
        clockIntervalId = setInterval(updateLiveOverlay, 1000);
    }

    function stopLiveOverlayClock() {
        if (clockIntervalId) {
            clearInterval(clockIntervalId);
            clockIntervalId = null;
        }
    }

    function updateLiveOverlay() {
        const placeEl = document.getElementById('overlayPlace');
        const coordsEl = document.getElementById('overlayCoords');
        const timeEl = document.getElementById('overlayDateTime');

        if (placeEl) placeEl.textContent = lastPlaceName;

        if (coordsEl) {
            if (lastKnownPosition) {
                coordsEl.textContent =
                    `Lat: ${lastKnownPosition.latitude.toFixed(6)} | Lon: ${lastKnownPosition.longitude.toFixed(6)} (±${Math.round(lastKnownPosition.accuracy)}m)`;
            } else {
                coordsEl.textContent = 'Lat: acquiring... | Lon: acquiring...';
            }
        }

        if (timeEl) {
            const { dateStr, timeStr } = formatCaptureDateTime(new Date());
            timeEl.textContent = `${dateStr} • ${timeStr}`;
        }
    }

    async function maybeReverseGeocode(lat, lon) {
        if (isGeocoding) return;
        if (lastGeocodedCoords) {
            const dLat = Math.abs(lastGeocodedCoords.lat - lat);
            const dLon = Math.abs(lastGeocodedCoords.lon - lon);
            if (dLat < 0.0005 && dLon < 0.0005) return;
        }

        isGeocoding = true;
        try {
            const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}`;
            const res = await fetch(url, { headers: { 'Accept': 'application/json' } });
            if (res.ok) {
                const data = await res.json();
                lastPlaceName = formatPlaceName(data, lat, lon);
                lastGeocodedCoords = { lat, lon };
                updateLiveOverlay();
            }
        } catch (err) {
            console.warn('Reverse geocoding failed, using coordinates:', err);
            if (!lastGeocodedCoords) {
                lastPlaceName = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
            }
        } finally {
            isGeocoding = false;
        }
    }

    function formatPlaceName(geoData, lat, lon) {
        if (!geoData) return `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
        const addr = geoData.address || {};
        const parts = [
            addr.road || addr.pedestrian || addr.suburb || addr.neighbourhood,
            addr.city || addr.town || addr.village || addr.county,
            addr.state,
            addr.country
        ].filter(Boolean);

        if (parts.length > 0) return parts.join(', ');
        if (geoData.display_name) {
            return geoData.display_name.split(',').slice(0, 3).map(s => s.trim()).join(', ');
        }
        return `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
    }

    function formatCaptureDateTime(dateObj) {
        const dateStr = dateObj.toLocaleDateString('en-GB', {
            day: '2-digit',
            month: 'short',
            year: 'numeric'
        });
        const timeStr = dateObj.toLocaleTimeString('en-US', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: true
        });
        return { dateStr, timeStr, iso: dateObj.toISOString() };
    }

    async function captureGpsPhoto() {
        const video = document.getElementById('hazardCameraVideo');
        const canvas = document.getElementById('hazardCameraCanvas');
        const previewContainer = document.getElementById('cameraPreviewContainer');
        const capturedPreview = document.getElementById('dropzonePreview');
        const previewImg = document.getElementById('imagePreviewImg');
        const captureBtn = document.getElementById('capturePhotoBtn');
        const retakeBtn = document.getElementById('retakePhotoBtn');
        const stopBtn = document.getElementById('stopCameraBtn');

        if (!video || !canvas || !cameraStream || video.videoWidth === 0) {
            AppModule.showToast('Camera stream is not ready yet.', 'error');
            return;
        }

        if (!lastKnownPosition) {
            AppModule.showToast('Waiting for GPS fix before capturing photograph.', 'error');
            return;
        }

        const capturedAt = new Date();
        const { latitude, longitude, accuracy } = lastKnownPosition;
        const { dateStr, timeStr } = formatCaptureDateTime(capturedAt);
        const placeText = lastPlaceName || `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;

        const width = video.videoWidth;
        const height = video.videoHeight;
        canvas.width = width;
        canvas.height = height;

        const ctx = canvas.getContext('2d');
        ctx.drawImage(video, 0, 0, width, height);

        drawGpsWatermark(ctx, width, height, {
            place: placeText,
            latitude,
            longitude,
            accuracy,
            dateStr,
            timeStr
        });

        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
        if (!blob) {
            AppModule.showToast('Could not encode captured photograph.', 'error');
            return;
        }

        const fileName = `sirenroute_gps_${capturedAt.getTime()}.jpg`;
        selectedHazardFile = new File([blob], fileName, { type: 'image/jpeg' });

        const latInput = document.getElementById('hazardLat');
        const lonInput = document.getElementById('hazardLon');
        if (latInput) latInput.value = latitude.toFixed(6);
        if (lonInput) lonInput.value = longitude.toFixed(6);

        if (previewImg) {
            previewImg.src = URL.createObjectURL(blob);
        }

        stopGpsCamera();

        if (previewContainer) previewContainer.style.display = 'none';
        if (capturedPreview) capturedPreview.style.display = 'block';
        if (captureBtn) captureBtn.style.display = 'none';
        if (stopBtn) stopBtn.style.display = 'none';
        if (retakeBtn) retakeBtn.style.display = 'block';

        const metaBox = document.getElementById('captureMetadata');
        if (metaBox) metaBox.style.display = 'block';
        setText('capturePlace', placeText);
        setText('captureLatitude', latitude.toFixed(6));
        setText('captureLongitude', longitude.toFixed(6));
        setText('captureAccuracy', `±${Math.round(accuracy)} meters`);
        setText('captureDate', dateStr);
        setText('captureTime', timeStr);

        setCameraStatus('Photograph captured with verified GPS coordinates and timestamp.', 'ready');
        AppModule.showToast('GPS-stamped hazard photograph captured!', 'success');
    }

    function drawGpsWatermark(ctx, width, height, info) {
        const fontSize = Math.max(14, Math.round(width * 0.02));
        const lineHeight = Math.round(fontSize * 1.42);
        const padding = Math.round(fontSize * 0.9);
        const lines = [
            `SIRENROUTE VERIFIED GPS EVIDENCE`,
            `Place: ${info.place}`,
            `Lat: ${info.latitude.toFixed(6)}   Lon: ${info.longitude.toFixed(6)}   (±${Math.round(info.accuracy)}m)`,
            `Captured: ${info.dateStr}  ${info.timeStr}`
        ];

        const bannerHeight = padding * 2 + lines.length * lineHeight;
        const bannerY = height - bannerHeight;

        ctx.save();
        ctx.fillStyle = 'rgba(8, 12, 20, 0.82)';
        ctx.fillRect(0, bannerY, width, bannerHeight);

        ctx.fillStyle = '#06b6d4';
        ctx.fillRect(0, bannerY, 6, bannerHeight);

        lines.forEach((line, idx) => {
            const y = bannerY + padding + fontSize + idx * lineHeight;
            if (idx === 0) {
                ctx.font = `700 ${Math.round(fontSize * 0.85)}px "JetBrains Mono", monospace`;
                ctx.fillStyle = '#38bdf8';
            } else if (idx === 3) {
                ctx.font = `600 ${fontSize}px "JetBrains Mono", monospace`;
                ctx.fillStyle = '#fcd34d';
            } else {
                ctx.font = `600 ${fontSize}px "JetBrains Mono", monospace`;
                ctx.fillStyle = '#f8fafc';
            }
            ctx.fillText(line, padding + 8, y, width - (padding * 2 + 12));
        });
        ctx.restore();
    }

    function stopGpsCamera() {
        stopLiveOverlayClock();

        if (gpsWatchId !== null && navigator.geolocation) {
            navigator.geolocation.clearWatch(gpsWatchId);
            gpsWatchId = null;
        }

        if (cameraStream) {
            cameraStream.getTracks().forEach(track => track.stop());
            cameraStream = null;
        }

        const video = document.getElementById('hazardCameraVideo');
        if (video) {
            video.srcObject = null;
        }

        const previewContainer = document.getElementById('cameraPreviewContainer');
        const captureBtn = document.getElementById('capturePhotoBtn');
        const stopBtn = document.getElementById('stopCameraBtn');
        const startBtn = document.getElementById('startCameraBtn');
        const placeholder = document.getElementById('dropzoneContent');

        if (previewContainer) previewContainer.style.display = 'none';
        if (captureBtn) captureBtn.style.display = 'none';
        if (stopBtn) stopBtn.style.display = 'none';

        if (!selectedHazardFile) {
            if (startBtn) startBtn.style.display = 'block';
            if (placeholder) placeholder.style.display = 'flex';
        }
    }

    function clearCapturedPhoto() {
        selectedHazardFile = null;
        const previewImg = document.getElementById('imagePreviewImg');
        if (previewImg && previewImg.src && previewImg.src.startsWith('blob:')) {
            URL.revokeObjectURL(previewImg.src);
        }
        if (previewImg) previewImg.src = '';

        const capturedPreview = document.getElementById('dropzonePreview');
        const placeholder = document.getElementById('dropzoneContent');
        const metaBox = document.getElementById('captureMetadata');
        const startBtn = document.getElementById('startCameraBtn');
        const retakeBtn = document.getElementById('retakePhotoBtn');
        const latInput = document.getElementById('hazardLat');
        const lonInput = document.getElementById('hazardLon');

        if (capturedPreview) capturedPreview.style.display = 'none';
        if (placeholder) placeholder.style.display = 'flex';
        if (metaBox) metaBox.style.display = 'none';
        if (retakeBtn) retakeBtn.style.display = 'none';
        if (startBtn) startBtn.style.display = 'block';
        if (latInput) latInput.value = '';
        if (lonInput) lonInput.value = '';
    }

    function setCameraStatus(message, state = 'neutral') {
        const statusEl = document.getElementById('cameraStatus');
        if (!statusEl) return;
        statusEl.textContent = message;
        statusEl.className = `camera-status ${state}`;
    }

    function setText(id, val) {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
    }

    function bindFilterEvents() {
        const statusFilter = document.getElementById('statusFilter');
        const severityFilter = document.getElementById('severityFilter');
        const searchInput = document.getElementById('hazardSearchInput');

        if (statusFilter) statusFilter.addEventListener('change', renderHazardsFeed);
        if (severityFilter) severityFilter.addEventListener('change', renderHazardsFeed);
        if (searchInput) searchInput.addEventListener('input', renderHazardsFeed);
    }

    function bindExportEvents() {
        const geoBtn = document.getElementById('exportGeoJsonBtn');
        const csvBtn = document.getElementById('exportCsvBtn');
        if (geoBtn) geoBtn.addEventListener('click', exportGeoJson);
        if (csvBtn) csvBtn.addEventListener('click', exportCsv);
    }

    async function loadHazards() {
        try {
            const response = await fetch(`${API_BASE}/hazards`);
            if (!response.ok) throw new Error('API fetch failed');
            const data = await response.json();
            allHazards = data.hazards || [];

            MapModule.renderHazards(allHazards);
            renderHazardsFeed();
            updateCountersAndCivic();
            AppModule.setBackendStatus(true);
        } catch (err) {
            console.warn('Error fetching hazards:', err);
            AppModule.setBackendStatus(false);
        }
    }

    async function handleReportSubmit(e) {
        e.preventDefault();

        const token = AppModule.getAuthToken();
        if (!token) {
            AppModule.showToast('Please log in first.', 'error');
            return;
        }

        const hazardType = document.getElementById('hazardType').value;
        const severityInput = document.querySelector('input[name="severity"]:checked');
        const severity = severityInput ? severityInput.value : 'medium';
        const description = document.getElementById('hazardDescription').value.trim();
        const lat = document.getElementById('hazardLat').value;
        const lon = document.getElementById('hazardLon').value;

        if (!selectedHazardFile) {
            AppModule.showToast('Please open the camera and capture a GPS-stamped photograph of the hazard first.', 'error');
            setCameraStatus('Photograph required: open the camera and capture the road hazard before submitting.', 'error');
            return;
        }

        if (!lat || !lon) {
            AppModule.showToast('GPS coordinates are missing. Retake the photograph with GPS enabled.', 'error');
            return;
        }

        const submitBtn = document.getElementById('submitHazardBtn');
        const aiCard = document.getElementById('aiVerificationCard');
        const aiBody = document.getElementById('aiAnalysisBody');

        submitBtn.disabled = true;
        submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Running Gemini 3.5 Flash Vision...';
        aiCard.style.display = 'block';
        aiBody.innerHTML = '<i class="fa-solid fa-brain fa-beat"></i> Inspecting GPS-stamped hazard photograph for authenticity & severity...';

        try {
            const formData = new FormData();
            formData.append('hazard_type', hazardType);
            formData.append('severity', severity);
            formData.append('description', description);
            formData.append('latitude', lat);
            formData.append('longitude', lon);
            formData.append('image', selectedHazardFile);

            const customKey = localStorage.getItem('sirenroute_gemini_key');
            if (customKey) formData.append('gemini_api_key', customKey);

            const response = await fetch(`${API_BASE}/report`, {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${token}` },
                body: formData
            });

            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'Submission failed');

            if (result.user) {
                AppModule.setCurrentUser(result.user);
            }

            const isVerified = result.status === 'verified';
            const badgeColor = isVerified ? '#059669' : (result.status === 'rejected' ? '#dc2626' : '#d97706');
            const confidencePct = result.confidence !== undefined ? `${Math.round(result.confidence * 100)}%` : 'N/A';

            aiBody.innerHTML = `
                <div style="margin-bottom: 6px; font-weight: 800; color: ${badgeColor};">
                    Status: ${result.status.toUpperCase()} (Confidence: ${confidencePct})
                </div>
                <div>${escapeHtml(result.ai_analysis)}</div>
            `;

            if (isVerified) {
                AppModule.showToast(`Hazard verified by Gemini AI! +${result.points_earned || 50} Safety Points earned!`, 'success');
                RoutesModule.playRadioAlert('New hazard verified and added to safety network.');
            } else if (result.status === 'rejected') {
                AppModule.showToast('Report flagged as invalid by Gemini AI Vision (0 points awarded).', 'error');
            } else {
                AppModule.showToast('Report submitted for review (0 points until verified).', 'info');
            }

            document.getElementById('hazardDescription').value = '';
            clearCapturedPhoto();
            setCameraStatus('Camera not started.', 'neutral');

            await loadHazards();
        } catch (err) {
            console.error('Report submission error:', err);
            aiBody.innerHTML = `<span style="color: #dc2626;">Error: ${escapeHtml(err.message)}</span>`;
            AppModule.showToast(err.message, 'error');
        } finally {
            submitBtn.disabled = false;
            submitBtn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Submit & Verify Hazard (+50 PTS)';
        }
    }

    function zoomToHazard(lat, lon) {
        AppModule.switchTab('routesTab');
        setTimeout(() => {
            MapModule.flyTo(lat, lon, 16);
        }, 280);
    }

    function renderHazardsFeed() {
        const container = document.getElementById('hazardsListContainer');
        if (!container) return;

        const statusVal = document.getElementById('statusFilter')?.value || 'all';
        const severityVal = document.getElementById('severityFilter')?.value || 'all';
        const searchQuery = (document.getElementById('hazardSearchInput')?.value || '').trim().toLowerCase();

        const filtered = allHazards.filter(h => {
            if (statusVal !== 'all' && h.status !== statusVal) return false;
            if (severityVal !== 'all' && h.severity !== severityVal) return false;
            if (searchQuery) {
                const descMatch = (h.description || '').toLowerCase().includes(searchQuery);
                const typeMatch = (h.hazard_type || '').toLowerCase().replace('_', ' ').includes(searchQuery);
                const statusMatch = (h.status || '').toLowerCase().includes(searchQuery);
                if (!descMatch && !typeMatch && !statusMatch) return false;
            }
            return true;
        });

        if (filtered.length === 0) {
            container.innerHTML = `
                <div style="text-align:center; padding: 30px; color: var(--text-muted); grid-column: 1 / -1;">
                    <i class="fa-solid fa-shield-check" style="font-size: 2rem; margin-bottom: 8px; display: block;"></i>
                    No hazard reports match your current filters.
                </div>
            `;
            return;
        }

        container.innerHTML = filtered.map(h => {
            const typeLabel = (h.hazard_type || 'hazard').replace('_', ' ').toUpperCase();
            const statusClass = h.status || 'pending';
            const sevClass = h.severity || 'medium';
            const resolvedStyle = h.resolved ? 'opacity: 0.65; border-style: dashed;' : '';
            const resolvedBadge = h.resolved ? '<span class="badge verified">REPAIRED</span>' : '';
            const reporterLabel = h.reporter_name ? ` • by ${escapeHtml(h.reporter_name)}` : '';

            return `
                <div class="hazard-card" style="${resolvedStyle}">
                    <div class="hazard-card-top">
                        <span class="hazard-type-tag">${typeLabel}</span>
                        <div style="display:flex; gap:4px; align-items:center;">
                            ${resolvedBadge}
                            <span class="badge ${sevClass}">${sevClass}</span>
                            <span class="badge ${statusClass}">${statusClass}</span>
                        </div>
                    </div>
                    <div class="hazard-desc">${escapeHtml(h.description)}</div>
                    ${h.image_url ? `<img src="${h.image_url}" class="hazard-thumbnail" alt="Evidence" loading="lazy">` : ''}
                    <div class="hazard-card-footer">
                        <span>${h.latitude.toFixed(4)}, ${h.longitude.toFixed(4)}${reporterLabel}</span>
                        <div class="hazard-actions">
                            <button class="btn-card-action" onclick="ReportsModule.zoomToHazard(${h.latitude}, ${h.longitude})" title="View on map">
                                <i class="fa-solid fa-location-crosshairs"></i>
                            </button>
                            <button class="btn-card-action" onclick="ReportsModule.upvoteHazard(${h.id})" title="Confirm hazard exists">
                                <i class="fa-solid fa-thumbs-up"></i> ${h.upvotes || 0}
                            </button>
                            ${!h.resolved ? `
                            <button class="btn-card-action" onclick="ReportsModule.resolveHazard(${h.id})" title="Mark as Repaired / Cleared">
                                <i class="fa-solid fa-check-double"></i>
                            </button>` : ''}
                            <button class="btn-card-action btn-del" onclick="ReportsModule.deleteHazard(${h.id})" title="Delete report">
                                <i class="fa-solid fa-trash"></i>
                            </button>
                        </div>
                    </div>
                </div>
            `;
        }).join('');
    }

    function updateCountersAndCivic() {
        const activeCount = allHazards.filter(h => h.status !== 'rejected' && !h.resolved).length;
        const navCount = document.getElementById('navActiveHazardsCount');
        const tabCount = document.getElementById('tabHazardsCount');
        if (navCount) navCount.textContent = activeCount;
        if (tabCount) tabCount.textContent = allHazards.length;

        const totalEl = document.getElementById('civicTotalHazards');
        const urgentEl = document.getElementById('civicUrgentCount');
        const rateEl = document.getElementById('civicVerifyRate');
        const resolvedEl = document.getElementById('civicResolvedCount');
        const breakdownEl = document.getElementById('civicTypeBreakdown');

        if (!totalEl) return;

        const total = allHazards.length;
        const urgent = allHazards.filter(h => h.severity === 'high' && !h.resolved).length;
        const verified = allHazards.filter(h => h.status === 'verified').length;
        const resolved = allHazards.filter(h => h.resolved).length;
        const verifyRate = total > 0 ? Math.round((verified / total) * 100) : 0;

        totalEl.textContent = total;
        urgentEl.textContent = urgent;
        rateEl.textContent = `${verifyRate}%`;
        resolvedEl.textContent = resolved;

        const counts = {};
        allHazards.forEach(h => {
            const t = h.hazard_type || 'other';
            counts[t] = (counts[t] || 0) + 1;
        });

        if (breakdownEl) {
            breakdownEl.innerHTML = Object.entries(counts).map(([type, count]) => {
                const pct = total > 0 ? Math.round((count / total) * 100) : 0;
                return `
                    <div class="breakdown-item">
                        <span style="text-transform: capitalize; font-weight: 600;">${type.replace('_', ' ')}</span>
                        <span style="font-family: 'JetBrains Mono', monospace; color: var(--primary);">${count} (${pct}%)</span>
                    </div>
                `;
            }).join('');
        }
    }

    function renderCouponsCatalog() {
        const container = document.getElementById('couponsGridContainer');
        if (!container) return;

        container.innerHTML = couponsCatalog.map(c => `
            <div class="coupon-card">
                <div class="coupon-left">
                    <div class="coupon-icon-box"><i class="fa-solid ${c.icon}"></i></div>
                    <div class="coupon-info">
                        <h4>${c.title}</h4>
                        <span class="coupon-partner">${c.partner} • ${c.category}</span>
                        <div class="coupon-desc">${c.description}</div>
                    </div>
                </div>
                <div class="coupon-right">
                    <span class="points-cost-tag">${c.pointsCost} PTS</span>
                    <button class="btn-redeem" onclick="ReportsModule.redeemCoupon('${c.id}')">Redeem</button>
                </div>
            </div>
        `).join('');
    }

    async function redeemCoupon(couponId) {
        const coupon = couponsCatalog.find(c => c.id === couponId);
        if (!coupon) return;

        const token = AppModule.getAuthToken();
        if (!token) {
            AppModule.showToast('Please log in to redeem partner coupons.', 'error');
            return;
        }

        try {
            const res = await fetch(`${API_BASE}/api/rewards/redeem`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({ points_cost: coupon.pointsCost })
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Could not redeem coupon');

            if (data.user) {
                AppModule.setCurrentUser(data.user);
            }

            document.getElementById('modalCouponTitle').textContent = coupon.title;
            document.getElementById('modalCouponPartner').textContent = `Partner: ${coupon.partner}`;
            document.getElementById('modalCouponDesc').textContent = coupon.description;
            document.getElementById('modalDiscountCode').textContent = coupon.code;
            document.getElementById('couponModal').style.display = 'flex';

            AppModule.showToast(`Redeemed ${coupon.title}!`, 'success');
        } catch (err) {
            AppModule.showToast(err.message, 'error');
        }
    }

    async function upvoteHazard(id) {
        try {
            const res = await fetch(`${API_BASE}/hazards/${id}/upvote`, { method: 'POST' });
            if (res.ok) {
                AppModule.showToast('Confirmed hazard report', 'success');
                loadHazards();
            }
        } catch (err) {
            console.error(err);
        }
    }

    async function resolveHazard(id) {
        const currentUser = AppModule.getCurrentUser();
        const hazard = allHazards.find(h => h.id === id);
        const canManage = Boolean(
            currentUser && (currentUser.is_admin || (hazard && hazard.user_id && hazard.user_id === currentUser.id))
        );

        if (!canManage) {
            AppModule.showToast('Not allowed to modify this hazard', 'error');
            return;
        }

        const token = AppModule.getAuthToken();
        try {
            const res = await fetch(`${API_BASE}/hazards/${id}/resolve`, {
                method: 'POST',
                headers: token ? { 'Authorization': `Bearer ${token}` } : {}
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Not allowed to modify this hazard');
            AppModule.showToast('Hazard marked as repaired', 'success');
            loadHazards();
        } catch (err) {
            AppModule.showToast(err.message, 'error');
        }
    }

    async function deleteHazard(id) {
        const currentUser = AppModule.getCurrentUser();
        const hazard = allHazards.find(h => h.id === id);
        const canDelete = Boolean(
            currentUser && (currentUser.is_admin || (hazard && hazard.user_id && hazard.user_id === currentUser.id))
        );

        if (!canDelete) {
            AppModule.showToast('Not allowed to delete', 'error');
            return;
        }

        if (!confirm('Remove this hazard report from the active database?')) return;

        const token = AppModule.getAuthToken();
        try {
            const res = await fetch(`${API_BASE}/hazards/${id}`, {
                method: 'DELETE',
                headers: token ? { 'Authorization': `Bearer ${token}` } : {}
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Not allowed to delete');
            AppModule.showToast('Report removed', 'info');
            loadHazards();
        } catch (err) {
            AppModule.showToast(err.message, 'error');
        }
    }

    function exportGeoJson() {
        const geojson = {
            type: 'FeatureCollection',
            features: allHazards.map(h => ({
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [h.longitude, h.latitude] },
                properties: {
                    id: h.id,
                    type: h.hazard_type,
                    severity: h.severity,
                    status: h.status,
                    resolved: h.resolved,
                    description: h.description
                }
            }))
        };
        downloadFile(JSON.stringify(geojson, null, 2), 'sirenroute_civic_hazards.geojson', 'application/json');
        AppModule.showToast('GeoJSON spatial dataset exported!', 'success');
    }

    function exportCsv() {
        const headers = ['ID', 'Type', 'Severity', 'Status', 'Resolved', 'Latitude', 'Longitude', 'Upvotes', 'Description'];
        const rows = allHazards.map(h => [
            h.id, h.hazard_type, h.severity, h.status, h.resolved,
            h.latitude, h.longitude, h.upvotes, `"${(h.description || '').replace(/"/g, '""')}"`
        ]);
        const csv = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
        downloadFile(csv, 'sirenroute_civic_hazards.csv', 'text/csv');
        AppModule.showToast('CSV maintenance spreadsheet exported!', 'success');
    }

    function downloadFile(content, filename, mimeType) {
        const blob = new Blob([content], { type: mimeType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
    }

    function escapeHtml(str) {
        if (!str) return '';
        return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    return {
        init,
        loadHazards,
        getHazards: () => allHazards,
        zoomToHazard,
        upvoteHazard,
        resolveHazard,
        deleteHazard,
        redeemCoupon
    };
})();