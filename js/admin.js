const API_BASE = "https://previous-paper-mela.onrender.com";

document.addEventListener("DOMContentLoaded", () => {
    const loginSection = document.getElementById("adminLoginSection");
    const uploadSection = document.getElementById("adminUploadSection");
    const loginForm = document.getElementById("adminLoginForm");
    const otpForm = document.getElementById("adminOtpForm");
    const uploadForm = document.getElementById("paperUploadForm");

    const loginMsg = document.getElementById("adminLoginMessage");
    const otpMsg = document.getElementById("otpMessage");
    const uploadMsg = document.getElementById("uploadStatus");
    const logoutBtn = document.getElementById("adminLogoutBtn");

    const tokenKey = "ppmAdminToken";

    // Management elements
    const paperList = document.getElementById("paperList");
    const paperCount = document.getElementById("paperCount");
    const managementStatus = document.getElementById("paperManagementStatus");
    const semesterFilter = document.getElementById("semesterFilter");
    const paperSearch = document.getElementById("paperSearch");
    const refreshBtn = document.getElementById("refreshPapersBtn");

    // Edit dialog elements
    const editDialog = document.getElementById("editPaperDialog");
    const editForm = document.getElementById("editPaperForm");
    const editMessage = document.getElementById("editPaperMessage");
    const cancelEditBtn = document.getElementById("cancelEditBtn");

    let cachedPapers = [];

    // Message helper
    function message(element, text, success = false) {
        if (!element) return;

        element.textContent = text;
        element.className = success
            ? "message success"
            : "message error";
    }

    // Admin token
    function token() {
        return sessionStorage.getItem(tokenKey);
    }

    // Authorization headers
    function authHeaders(extra = {}) {
        return {
            ...extra,
            Authorization: `Bearer ${token()}`
        };
    }

    // Display login
    function showLogin() {
        if (loginSection) loginSection.hidden = false;
        if (uploadSection) uploadSection.hidden = true;
    }

    // Display admin dashboard
    function showUpload() {
        if (loginSection) loginSection.hidden = true;
        if (uploadSection) uploadSection.hidden = false;

        loadPapers();
    }

    // Handle expired admin token
    function handleUnauthorized(response) {
        if (response.status === 401) {
            sessionStorage.removeItem(tokenKey);
            showLogin();

            message(
                loginMsg,
                "Admin session expired. Please login again."
            );

            return true;
        }

        return false;
    }

    // Restore session
    if (token()) {
        showUpload();
    } else {
        showLogin();
    }

    // ==========================================
    // STEP 1: ADMIN LOGIN
    // ==========================================

    if (loginForm) {
        loginForm.addEventListener("submit", async (event) => {
            event.preventDefault();

            const email = document.getElementById("adminEmail").value.trim();
            const password = document.getElementById("adminPassword").value;
            const securityPassword = document.getElementById("adminPassword2").value;

            const button = loginForm.querySelector("button[type='submit']");
            button.disabled = true;

            message(
                loginMsg,
                "Verifying credentials and sending OTP...",
                true
            );

            try {
                const response = await fetch(`${API_BASE}/api/admin/login`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json"
                    },
                    body: JSON.stringify({
                        email,
                        password,
                        securityPassword
                    })
                });

                const data = await response.json();

                if (!response.ok || !data.success) {
                    throw new Error(data.message || "Login failed.");
                }

                otpForm.hidden = false;

                message(
                    loginMsg,
                    "OTP sent to your Gmail. Check your inbox.",
                    true
                );

            } catch (error) {
                message(loginMsg, error.message || "Login failed.");
            } finally {
                button.disabled = false;
            }
        });
    }

    // ==========================================
    // STEP 2: OTP VERIFICATION
    // ==========================================

    if (otpForm) {
        otpForm.addEventListener("submit", async (event) => {
            event.preventDefault();

            const email = document.getElementById("adminEmail").value.trim();
            const otp = document.getElementById("adminOtp").value.trim();

            const button = otpForm.querySelector("button[type='submit']");
            button.disabled = true;

            message(otpMsg, "Verifying OTP...", true);

            try {
                const response = await fetch(`${API_BASE}/api/admin/verify-otp`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json"
                    },
                    body: JSON.stringify({
                        email,
                        otp
                    })
                });

                const data = await response.json();

                if (!response.ok || !data.success || !data.token) {
                    throw new Error(data.message || "OTP verification failed.");
                }

                sessionStorage.setItem(tokenKey, data.token);

                otpForm.hidden = true;

                message(
                    otpMsg,
                    "Verification successful!",
                    true
                );

                showUpload();

            } catch (error) {
                message(otpMsg, error.message || "Incorrect OTP.");
            } finally {
                button.disabled = false;
            }
        });
    }

    // ==========================================
    // STEP 3: UPLOAD PAPER
    // ==========================================

    if (uploadForm) {
        uploadForm.addEventListener("submit", async (event) => {
            event.preventDefault();

            const fileInput = document.getElementById("pdfFile");

            if (!token()) {
                showLogin();
                message(uploadMsg, "Your session expired. Please login again.");
                return;
            }

            if (!fileInput.files.length) {
                message(uploadMsg, "Please select a PDF file.");
                return;
            }

            const file = fileInput.files[0];

            if (file.type !== "application/pdf") {
                message(uploadMsg, "Only PDF files are allowed.");
                return;
            }

            if (file.size > 20 * 1024 * 1024) {
                message(uploadMsg, "PDF must be smaller than 20 MB.");
                return;
            }

            const formData = new FormData(uploadForm);
            const button = document.getElementById("uploadPaperBtn");

            button.disabled = true;
            message(uploadMsg, "Uploading paper...", true);

            try {
                const response = await fetch(`${API_BASE}/api/papers/upload`, {
                    method: "POST",
                    headers: authHeaders(),
                    body: formData
                });

                const data = await response.json();

                if (handleUnauthorized(response)) {
                    throw new Error(data.message || "Session expired.");
                }

                if (!response.ok || !data.success) {
                    throw new Error(data.message || "Upload failed.");
                }

                uploadForm.reset();

                message(
                    uploadMsg,
                    "PDF uploaded successfully!",
                    true
                );

                await loadPapers();

            } catch (error) {
                message(uploadMsg, error.message || "Upload failed.");
            } finally {
                button.disabled = false;
            }
        });
    }

    // ==========================================
    // STEP 4: LOAD ALL PAPERS
    // ==========================================

    async function loadPapers() {
        if (!paperList) return;

        paperList.innerHTML = "";

        message(
            managementStatus,
            "Loading papers...",
            true
        );

        try {
            const response = await fetch(`${API_BASE}/api/papers`);
            const data = await response.json();

            if (!response.ok || !data.success) {
                throw new Error(data.message || "Could not load papers.");
            }

            cachedPapers = Array.isArray(data.papers)
                ? data.papers
                : [];

            message(
                managementStatus,
                "Paper list loaded.",
                true
            );

            renderPapers();

        } catch (error) {
            message(
                managementStatus,
                error.message || "Could not load papers."
            );

            paperList.innerHTML =
                "<p>No papers could be loaded. Check that the backend is running.</p>";

            if (paperCount) {
                paperCount.textContent = "";
            }
        }
    }

    // ==========================================
    // STEP 5: DISPLAY / FILTER PAPERS
    // ==========================================

    function renderPapers() {
        if (!paperList) return;

        const semester = semesterFilter?.value || "all";
        const query = (paperSearch?.value || "").trim().toLowerCase();

        const filtered = cachedPapers.filter((paper) => {
            const semesterMatch =
                semester === "all" ||
                String(paper.semester) === semester;

            const searchText = `
                ${paper.subject || ""}
                ${paper.year || ""}
                ${paper.type || ""}
                ${paper.semester || ""}
            `.toLowerCase();

            const searchMatch =
                !query || searchText.includes(query);

            return semesterMatch && searchMatch;
        });

        paperList.innerHTML = "";

        if (paperCount) {
            paperCount.textContent =
                `Showing ${filtered.length} of ${cachedPapers.length} paper(s)`;
        }

        if (!filtered.length) {
            paperList.innerHTML = `
                <div class="paper-item">
                    <p>No papers match this filter.</p>
                </div>
            `;
            return;
        }

        filtered.forEach((paper) => {
            const card = document.createElement("article");
            card.className = "paper-item";

            const top = document.createElement("div");
            top.className = "paper-item-top";

            const info = document.createElement("div");

            const title = document.createElement("div");
            title.className = "paper-title";
            title.textContent = paper.subject || "Untitled subject";

            const meta = document.createElement("div");
            meta.className = "paper-meta";
            meta.textContent =
                `Semester ${paper.semester} · ${paper.year} · ${
                    paper.type === "live" ? "New / Live" : "Previous Year"
                }`;

            info.append(title, meta);

            const actions = document.createElement("div");
            actions.className = "paper-actions";

            // Edit button
            const editBtn = document.createElement("button");
            editBtn.type = "button";
            editBtn.textContent = "Edit";

            editBtn.addEventListener("click", () => {
                openEdit(paper);
            });

            // Delete button
            const deleteBtn = document.createElement("button");
            deleteBtn.type = "button";
            deleteBtn.className = "delete-btn";
            deleteBtn.textContent = "Delete";

            deleteBtn.addEventListener("click", () => {
                deletePaper(paper);
            });

            actions.append(editBtn, deleteBtn);
            top.append(info, actions);
            card.append(top);
            paperList.append(card);
        });
    }

    // ==========================================
    // STEP 6: EDIT PAPER
    // ==========================================

    function openEdit(paper) {
        document.getElementById("editPaperId").value = paper._id;
        document.getElementById("editSemester").value = String(paper.semester);
        document.getElementById("editYear").value = paper.year;
        document.getElementById("editSubject").value = paper.subject || "";
        document.getElementById("editType").value = paper.type || "previous";

        message(editMessage, "", true);

        editDialog.showModal();
    }

    // ==========================================
    // STEP 7: DELETE PAPER + PDF
    // ==========================================

    async function deletePaper(paper) {
        const confirmed = window.confirm(
            `Delete this paper permanently?\n\n` +
            `${paper.subject}\n` +
            `Semester ${paper.semester} · ${paper.year}\n\n` +
            `The PDF file will also be deleted. This cannot be undone.`
        );

        if (!confirmed) return;

        message(
            managementStatus,
            `Deleting ${paper.subject}...`,
            true
        );

        try {
            const response = await fetch(
                `${API_BASE}/api/papers/${encodeURIComponent(paper._id)}`,
                {
                    method: "DELETE",
                    headers: authHeaders()
                }
            );

            const data = await response.json();

            if (handleUnauthorized(response)) {
                throw new Error(data.message || "Admin session expired.");
            }

            if (!response.ok || !data.success) {
                throw new Error(data.message || "Delete failed.");
            }

            message(
                managementStatus,
                "Paper and PDF deleted successfully.",
                true
            );

            await loadPapers();

        } catch (error) {
            message(
                managementStatus,
                error.message || "Delete failed."
            );
        }
    }

    // ==========================================
    // STEP 8: SAVE EDITED PAPER
    // ==========================================

    if (editForm) {
        editForm.addEventListener("submit", async (event) => {
            event.preventDefault();

            const id = document.getElementById("editPaperId").value;
            const button = document.getElementById("saveEditBtn");

            const payload = {
                semester: Number(document.getElementById("editSemester").value),
                subject: document.getElementById("editSubject").value.trim(),
                year: Number(document.getElementById("editYear").value),
                type: document.getElementById("editType").value
            };

            button.disabled = true;

            message(editMessage, "Saving changes...", true);

            try {
                const response = await fetch(
                    `${API_BASE}/api/papers/${encodeURIComponent(id)}`,
                    {
                        method: "PATCH",
                        headers: authHeaders({
                            "Content-Type": "application/json"
                        }),
                        body: JSON.stringify(payload)
                    }
                );

                const data = await response.json();

                if (handleUnauthorized(response)) {
                    throw new Error(data.message || "Admin session expired.");
                }

                if (!response.ok || !data.success) {
                    throw new Error(data.message || "Update failed.");
                }

                editDialog.close();

                message(
                    managementStatus,
                    "Paper details updated successfully.",
                    true
                );

                await loadPapers();

            } catch (error) {
                message(
                    editMessage,
                    error.message || "Update failed."
                );
            } finally {
                button.disabled = false;
            }
        });
    }

    // Cancel edit
    if (cancelEditBtn) {
        cancelEditBtn.addEventListener("click", () => {
            editDialog.close();
        });
    }

    // Refresh paper list
    if (refreshBtn) {
        refreshBtn.addEventListener("click", loadPapers);
    }

    // Semester filter
    if (semesterFilter) {
        semesterFilter.addEventListener("change", renderPapers);
    }

    // Search
    if (paperSearch) {
        paperSearch.addEventListener("input", renderPapers);
    }

    // ==========================================
    // STEP 9: ADMIN LOGOUT
    // ==========================================

    if (logoutBtn) {
        logoutBtn.addEventListener("click", async () => {
            const currentToken = token();

            try {
                if (currentToken) {
                    await fetch(`${API_BASE}/api/admin/logout`, {
                        method: "POST",
                        headers: {
                            Authorization: `Bearer ${currentToken}`
                        }
                    });
                }
            } catch (_) {
                // Clear local session even if request fails.
            }

            sessionStorage.removeItem(tokenKey);

            if (otpForm) {
                otpForm.hidden = true;
            }

            if (loginForm) {
                loginForm.reset();
            }

            showLogin();

            message(
                loginMsg,
                "Logged out successfully.",
                true
            );
        });
    }
});