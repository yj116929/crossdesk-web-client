(() => {
  const config = window.CROSSDESK_CONFIG || {};
  const apiRoot = String(config.accountApiUrl || "").replace(/\/+$/, "");
  const ui = {
    signedOut: document.getElementById("account-signed-out"),
    signedIn: document.getElementById("account-signed-in"),
    status: document.getElementById("account-status"),
    email: document.getElementById("account-email"),
    devices: document.getElementById("account-devices"),
    dialog: document.getElementById("account-auth-dialog"),
    authForm: document.getElementById("account-auth-form"),
    authTitle: document.getElementById("account-auth-title"),
    authEmail: document.getElementById("account-auth-email"),
    authPassword: document.getElementById("account-auth-password"),
    authCode: document.getElementById("account-auth-code"),
    passwordLabel: document.getElementById("account-password-label"),
    codeLabel: document.getElementById("account-code-label"),
    authFeedback: document.getElementById("account-auth-feedback"),
    authSubmit: document.getElementById("account-auth-submit"),
    modeButton: document.getElementById("account-auth-mode"),
    resetButton: document.getElementById("account-auth-reset"),
    admin: document.getElementById("account-admin"),
    adminList: document.getElementById("account-admin-list"),
    allowList: document.getElementById("account-allow-list"),
    adminPage: document.getElementById("account-admin-page"),
  };
  const state = {
    accessToken: "",
    expiresAt: 0,
    user: null,
    installationId: "",
    challengeId: "",
    email: "",
    mode: "login",
    adminPage: 1,
    eventId: 0,
    pollTimer: 0,
    renewalTimer: 0,
    callbacks: new Set(),
    keys: null,
    accountScope: "",
    revoked: false,
    hostDeviceIds: new Set(),
  };

  function publish() {
    ui.signedOut.hidden = !!state.user;
    ui.signedIn.hidden = !state.user;
    ui.email.textContent = state.user?.email || "";
    document.getElementById("account-open-admin").hidden = !state.user?.admin;
    for (const callback of state.callbacks) callback(snapshot());
  }

  function snapshot() {
    return { user: state.user, installationId: state.installationId,
      accessToken: state.accessToken, expiresAt: state.expiresAt, revoked: state.revoked };
  }

  function clearAccountData() {
    ui.devices.replaceChildren();
    ui.adminList.replaceChildren();
    ui.allowList.replaceChildren();
    ui.admin.hidden = true;
    state.eventId = 0;
    state.hostDeviceIds.clear();
  }

  function apiUrl(path) {
    if (!apiRoot) throw new Error("账号服务地址未配置");
    return new URL(path.replace(/^\//, ""), `${apiRoot}/`).href;
  }

  async function request(path, options = {}, authenticated = false) {
    if (authenticated) await ensureAccessToken();
    const headers = new Headers(options.headers || {});
    headers.set("Accept", "application/json");
    if (options.body !== undefined) headers.set("Content-Type", "application/json");
    if (authenticated) headers.set("Authorization", `Bearer ${state.accessToken}`);
    const response = await fetch(apiUrl(path), {
      ...options, headers, cache: "no-store", credentials: "include",
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(typeof body.message === "string" ? body.message : "账号服务请求失败");
      error.code = typeof body.error === "string" ? body.error : "account_request_failed";
      error.status = response.status;
      throw error;
    }
    return { body, response };
  }

  async function refresh() {
    const { body } = await request("/api/auth/refresh", {
      method: "POST", body: "{}",
    });
    state.accessToken = body.accessToken || "";
    state.expiresAt = Number(body.expiresAt) || 0;
    const nextUser = body.user || null;
    if (state.user && nextUser && state.user.id !== nextUser.id) clearAccountData();
    state.user = nextUser;
    state.installationId = body.installationId || state.installationId;
    state.revoked = false;
    scheduleRenewal();
    publish();
    if (state.user && !state.installationId) await bindInstallation();
    return state.user;
  }

  function scheduleRenewal() {
    clearTimeout(state.renewalTimer);
    if (!state.accessToken || !state.expiresAt) return;
    state.renewalTimer = setTimeout(() => refresh().catch(handleSessionError),
      Math.max(5_000, state.expiresAt - Date.now() - 60_000));
  }

  async function ensureAccessToken() {
    if (!state.accessToken || state.expiresAt <= Date.now() + 30_000) await refresh();
  }

  async function accountKeys(accountId) {
    const scope = `${apiRoot}\n${accountId}`;
    if (state.keys && state.accountScope === scope) return state.keys;
    state.keys = await keyDatabase(scope);
    state.accountScope = scope;
    return state.keys;
  }

  function keyDatabase(scope) {
    return new Promise((resolve, reject) => {
      const opening = indexedDB.open("crossdesk-account-device-proof-v1", 1);
      opening.onupgradeneeded = () => opening.result.createObjectStore("keys");
      opening.onerror = () => reject(new Error("浏览器安全存储不可用"));
      opening.onsuccess = () => {
        const db = opening.result;
        const transaction = db.transaction("keys", "readwrite");
        const store = transaction.objectStore("keys");
        const reading = store.get(scope);
        reading.onsuccess = async () => {
          try {
            let pair = reading.result;
            const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
            resolve({ pair, publicKeyHex: hex(publicKey) });
          } catch (error) {
            if (reading.result) { reject(error); return; }
            crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])
              .then(pair => {
                const writing = db.transaction("keys", "readwrite");
                writing.objectStore("keys").put(pair, scope);
                writing.oncomplete = async () => {
                  try { resolve({ pair, publicKeyHex: hex(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))) }); }
                  catch (failure) { reject(failure); }
                };
                writing.onerror = () => reject(new Error("浏览器安全存储不可用"));
              }).catch(reject);
          }
        };
        transaction.onerror = () => reject(new Error("浏览器安全存储不可用"));
      };
    });
  }

  async function removeAccountKey(accountId) {
    const scope = `${apiRoot}\n${accountId}`;
    await new Promise((resolve, reject) => {
      const opening = indexedDB.open("crossdesk-account-device-proof-v1", 1);
      opening.onupgradeneeded = () => opening.result.createObjectStore("keys");
      opening.onerror = () => reject(new Error("浏览器安全存储不可用"));
      opening.onsuccess = () => {
        const db = opening.result;
        const transaction = db.transaction("keys", "readwrite");
        transaction.objectStore("keys").delete(scope);
        transaction.oncomplete = () => { db.close(); resolve(undefined); };
        transaction.onerror = () => { db.close(); reject(new Error("无法清除浏览器设备凭据")); };
      };
    });
    if (state.accountScope === scope) { state.keys = null; state.accountScope = ""; }
  }

  function hex(bytes) { return Array.from(bytes, value => value.toString(16).padStart(2, "0")).join(""); }
  function fromHex(value) { return Uint8Array.from(value.match(/.{2}/g) || [], part => parseInt(part, 16)); }

  async function bindInstallation() {
    if (!state.user) return;
    const keys = await accountKeys(state.user.id);
    const { body: challenge } = await request("/api/devices/challenge", {
      method: "POST", body: JSON.stringify({
        clientType: "web", name: navigator.userAgent.slice(0, 90) || "CrossDesk Web",
        platform: navigator.platform || "web", publicKey: keys.publicKeyHex,
      }),
    }, true);
    const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", keys.pair.privateKey,
      new TextEncoder().encode(challenge.transcript)));
    const { body } = await request("/api/devices/complete", {
      method: "POST", body: JSON.stringify({ challengeId: challenge.challengeId, signature: hex(signature) }),
    }, true);
    state.installationId = body.installation?.installationId || challenge.installationId;
    if (!state.installationId) throw new Error("服务端未确认浏览器安装绑定");
    await loadDevices();
  }

  async function signalLogin() {
    await ensureAccessToken();
    if (!state.user || !state.installationId) throw new Error("请先登录账号");
    const keys = await accountKeys(state.user.id);
    const { body } = await request("/api/auth/signal-assertion", { method: "POST", body: "{}" }, true);
    return { assertion: body.assertion, installationId: state.installationId,
      publicKey: keys.publicKeyHex, privateKey: keys.pair.privateKey };
  }

  async function proveSignalChallenge(challenge, identity) {
    if (!identity || challenge.user_id !== `A-${identity.installationId}`) throw new Error("信令设备挑战不匹配");
    const transcript = JSON.stringify(["crossdesk.device-login.v1", challenge.user_id,
      identity.publicKey, challenge.nonce]);
    const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", identity.privateKey,
      new TextEncoder().encode(transcript)));
    return { type: "login", user_id: challenge.user_id,
      device_key: { version: 1, public_key: identity.publicKey, nonce: challenge.nonce, signature: hex(signature) },
      session_resume_version: 1, heartbeat_version: 1, heartbeat_profile: "web", join_delivery_version: 1 };
  }

  function handleSessionError(error) {
    if (error?.status === 401 || ["refresh_invalid", "refresh_revoked", "refresh_replayed", "account_unavailable", "installation_revoked"].includes(error?.code)) {
      const previousAccount = state.user?.id;
      if (previousAccount && ["refresh_revoked", "refresh_replayed", "account_unavailable", "installation_revoked"].includes(error?.code))
        void removeAccountKey(previousAccount).catch(() => {});
      state.accessToken = ""; state.expiresAt = 0; state.user = null; state.installationId = "";
      clearTimeout(state.renewalTimer); clearTimeout(state.pollTimer); clearAccountData(); publish();
      window.dispatchEvent(new CustomEvent("crossdesk-account-signed-out", { detail: { revoked: true } }));
    } else {
      ui.status.textContent = "账号服务暂不可用，保留设备授权并稍后重试";
      clearTimeout(state.pollTimer);
      state.pollTimer = setTimeout(() => refresh().then(() => loadDevices()).catch(handleSessionError), 15_000);
    }
  }

  async function authenticate(path, data) {
    const { body } = await request(path, { method: "POST", body: JSON.stringify(data) });
    if (body.accessToken) {
      state.accessToken = body.accessToken;
      state.expiresAt = Number(body.expiresAt) || 0;
      const previousAccount = state.user?.id;
      state.user = body.user || null;
      if (previousAccount && previousAccount !== state.user?.id) {
        state.installationId = "";
        state.keys = null;
        state.accountScope = "";
        clearAccountData();
      }
      state.installationId = body.installationId || "";
      state.revoked = false;
      scheduleRenewal();
      if (!state.installationId) await bindInstallation();
      publish();
      await loadDevices();
      ui.dialog.close();
      window.dispatchEvent(new CustomEvent("crossdesk-account-signed-in"));
    }
    return body;
  }

  async function loadDevices() {
    if (!state.user) return;
    const { body } = await request("/api/devices", {}, true);
    const nodes = [];
    const hostDeviceIds = new Set();
    for (const installation of body.installations || []) {
      const group = document.createElement("section");
      group.className = "account-device";
      const heading = document.createElement("strong");
      heading.textContent = `${installation.name || installation.platform || "客户端"}${installation.current ? "（当前浏览器）" : ""}`;
      group.append(heading);
      const remove = document.createElement("button");
      remove.type = "button"; remove.className = "secondary-btn";
      remove.textContent = installation.current ? "移除此浏览器" : "移除客户端";
      remove.disabled = !installation.installationId;
      remove.addEventListener("click", () => revokeInstallation(installation.installationId));
      group.append(remove);
      for (const host of installation.hosts || []) {
        if (typeof host.id === "string") hostDeviceIds.add(host.id);
        const row = document.createElement("p");
        row.textContent = `主机 ${host.id} · ${host.online ? "在线" : "离线"} · ${host.platform || ""}`;
        group.append(row);
      }
      nodes.push(group);
    }
    state.hostDeviceIds = hostDeviceIds;
    ui.devices.replaceChildren(...nodes);
    publish();
    if (state.user.admin) await loadAdminPage(state.adminPage);
    scheduleEvents();
  }

  async function revokeInstallation(id) {
    if (!id || !confirm("移除此客户端将立即撤销其登录和设备绑定。继续吗？")) return;
    await request(`/api/devices/${encodeURIComponent(id)}`, { method: "DELETE" }, true);
    if (id === state.installationId) handleSessionError({ status: 401, code: "installation_revoked" });
    else await loadDevices();
  }

  function scheduleEvents() {
    clearTimeout(state.pollTimer);
    if (!state.user) return;
    state.pollTimer = setTimeout(async () => {
      try {
        const { body } = await request(`/api/devices/events?afterEventId=${state.eventId}&limit=100`, {}, true);
        for (const event of body.events || []) {
          state.eventId = Math.max(state.eventId, Number(event.eventId) || 0);
          if (event.installationId === state.installationId && event.eventType === "revoked") {
            handleSessionError({ status: 401, code: "installation_revoked" });
            return;
          }
        }
        if (body.events?.length) await loadDevices();
      } catch (error) { handleSessionError(error); return; }
      scheduleEvents();
    }, 10_000);
  }

  function button(label, action, danger = false) {
    const element = document.createElement("button");
    element.type = "button"; element.textContent = label;
    element.className = danger ? "secondary-btn danger" : "secondary-btn";
    element.addEventListener("click", action);
    return element;
  }

  async function loadAdminPage(page) {
    if (!state.user?.admin) return;
    state.adminPage = Math.max(1, page);
    const [accountsResult, emailsResult] = await Promise.all([
      request(`/api/admin/accounts?page=${state.adminPage}&pageSize=20`, {}, true),
      request("/api/admin/registration-emails", {}, true),
    ]);
    ui.adminPage.textContent = `${accountsResult.body.page} / ${Math.max(1, accountsResult.body.pages)}`;
    ui.adminList.replaceChildren(...(accountsResult.body.accounts || []).map(account => {
      const row = document.createElement("div"); row.className = "account-admin-row";
      const label = document.createElement("span");
      label.textContent = `${account.email} · ${account.disabled ? "已禁用" : "正常"}`;
      const turn = document.createElement("label");
      const toggle = document.createElement("input"); toggle.type = "checkbox"; toggle.checked = !!account.turnAccess;
      toggle.setAttribute("aria-label", `${account.email} TURN 中继权限`);
      toggle.addEventListener("change", async () => {
        try { await request(`/api/admin/accounts/${account.accountId}/turn-access`, { method: "PUT", body: JSON.stringify({ enabled: toggle.checked }) }, true); }
        catch (error) { toggle.checked = !toggle.checked; ui.status.textContent = error.message; }
      });
      turn.append(toggle, document.createTextNode(" TURN"));
      row.append(label, turn);
      if (!account.disabled && account.accountId !== state.user.id)
        row.append(button("禁用", async () => {
          await request(`/api/admin/accounts/${account.accountId}/disable`, { method: "POST", body: "{}" }, true);
          await loadAdminPage(state.adminPage);
        }, true));
      return row;
    }));
    ui.allowList.replaceChildren(...(emailsResult.body.emails || []).map(item => {
      const email = typeof item === "string" ? item : String(item.email || "");
      const row = document.createElement("div"); row.className = "account-admin-row";
      const label = document.createElement("span"); label.textContent = email;
      row.append(label, button("移除", async () => {
        await request("/api/admin/registration-emails", { method: "DELETE", body: JSON.stringify({ email }) }, true);
        await loadAdminPage(state.adminPage);
      }, true));
      return row;
    }));
  }

  async function startCodeFlow(mode) {
    state.challengeId = "";
    state.mode = mode;
    const reset = mode === "reset";
    const register = mode === "register";
    ui.authTitle.textContent = reset ? "找回密码" : register ? "创建账号" : "账号登录";
    ui.passwordLabel.textContent = reset ? "新密码" : "密码";
    ui.passwordLabel.hidden = reset;
    ui.authPassword.hidden = reset;
    ui.authPassword.required = !reset;
    ui.authCode.hidden = true;
    ui.codeLabel.hidden = true;
    ui.authSubmit.textContent = reset ? "发送验证码" : register ? "获取邮箱验证码" : "登录";
    ui.authFeedback.textContent = "";
    if (!ui.dialog.open) ui.dialog.showModal();
  }

  ui.authForm.addEventListener("submit", async event => {
    event.preventDefault();
    const email = ui.authEmail.value.trim();
    const password = ui.authPassword.value;
    const code = ui.authCode.value.trim();
    ui.authSubmit.disabled = true;
    try {
      if (state.mode === "login") {
        await authenticate("/api/auth/password-login", { email, password });
        return;
      }
      if (!state.challengeId) {
        const path = state.mode === "register"
          ? "/api/auth/register/start" : "/api/auth/password-reset/start";
        const { body } = await request(path, { method: "POST", body: JSON.stringify({ email }) });
        state.challengeId = body.challengeId || ""; state.email = email;
        if (state.mode === "reset" && !state.challengeId) {
          ui.authFeedback.textContent = "如果邮箱对应可用账号，验证码将发送到该邮箱。";
          return;
        }
        ui.authCode.hidden = false; ui.codeLabel.hidden = false;
        ui.authPassword.hidden = false;
        ui.passwordLabel.hidden = false;
        ui.passwordLabel.textContent = state.mode === "reset" ? "新密码" : "密码";
        ui.authPassword.required = true;
        ui.authPassword.autocomplete = state.mode === "reset" ? "new-password" : "current-password";
        ui.authSubmit.textContent = state.mode === "reset" ? "重置密码" : "验证并登录";
        ui.authFeedback.textContent = "验证码已发送，请查收邮箱。";
        ui.authCode.focus();
        return;
      }
      if (state.mode === "register") await authenticate("/api/auth/register/verify", { challengeId: state.challengeId, code, password });
      else {
        await request("/api/auth/password-reset/complete", { method: "POST", body: JSON.stringify({ challengeId: state.challengeId, code, password }) });
        state.challengeId = "";
        ui.authFeedback.textContent = "密码已重置，请使用新密码登录。";
        await startCodeFlow("login");
        ui.authEmail.value = email;
      }
      state.challengeId = "";
    } catch (error) { ui.authFeedback.textContent = error.message; }
    finally { ui.authSubmit.disabled = false; }
  });

  document.getElementById("account-open-login").addEventListener("click", () => startCodeFlow("login"));
  document.getElementById("account-auth-cancel").addEventListener("click", () => ui.dialog.close());
  ui.modeButton.addEventListener("click", () => {
    const next = state.mode === "register" ? "login" : "register";
    ui.modeButton.textContent = next === "login" ? "注册" : "登录";
    startCodeFlow(next);
  });
  ui.resetButton.addEventListener("click", () => startCodeFlow("reset"));
  document.getElementById("account-refresh-devices").addEventListener("click", () => loadDevices().catch(handleSessionError));
  document.getElementById("account-open-admin").addEventListener("click", async () => {
    ui.admin.hidden = !ui.admin.hidden;
    if (!ui.admin.hidden) await loadAdminPage(1).catch(handleSessionError);
  });
  document.getElementById("account-admin-previous").addEventListener("click", () => loadAdminPage(state.adminPage - 1).catch(handleSessionError));
  document.getElementById("account-admin-next").addEventListener("click", () => loadAdminPage(state.adminPage + 1).catch(handleSessionError));
  document.getElementById("account-allow-form").addEventListener("submit", async event => {
    event.preventDefault();
    const field = document.getElementById("account-allow-email");
    try {
      await request("/api/admin/registration-emails", { method: "POST", body: JSON.stringify({ email: field.value.trim() }) }, true);
      field.value = ""; await loadAdminPage(state.adminPage);
    } catch (error) { ui.status.textContent = error.message; }
  });
  document.getElementById("account-logout").addEventListener("click", async () => {
    try { await request("/api/auth/logout", { method: "POST", body: "{}" }, true); } catch {}
    state.accessToken = ""; state.expiresAt = 0; state.user = null; state.installationId = "";
    clearTimeout(state.pollTimer); clearTimeout(state.renewalTimer); clearAccountData(); publish();
    window.dispatchEvent(new CustomEvent("crossdesk-account-signed-out", { detail: { revoked: false } }));
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.user) {
      ensureAccessToken().then(loadDevices).catch(handleSessionError);
    }
  });

  const api = {
    initialize: async () => {
      if (!apiRoot) { ui.status.textContent = "尚未配置账号服务"; publish(); return null; }
      try { await refresh(); await loadDevices(); }
      catch (error) {
        if (error.status !== 401) ui.status.textContent = "账号服务暂不可用，设备连接需要先登录";
      }
      publish(); return state.user;
    },
    signalLogin,
    proveSignalChallenge,
    onChange(callback) { state.callbacks.add(callback); return () => state.callbacks.delete(callback); },
    get signedIn() { return !!state.user && !!state.installationId && !state.revoked; },
    get installationId() { return state.installationId; },
    ownsHostDevice(id) { return api.signedIn && state.hostDeviceIds.has(id); },
    refresh: () => refresh(),
  };
  window.CrossDeskAccount = api;
  publish();
})();
