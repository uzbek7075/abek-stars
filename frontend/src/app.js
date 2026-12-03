/**
 * AbekStars — App Controller (Luxury Espresso-Gold UI)
 */

const tg = window.Telegram?.WebApp;

if (tg) {
  tg.ready();
  tg.expand();
  try {
    tg.setHeaderColor('#0E0906');
    tg.setBackgroundColor('#0E0906');
  } catch (e) {}
}

// ===== Состояние =====
let currentTab = 'stars';
let catalog = {
  starPriceUzs: 220,
  minStars: 50,
  cardNumber: '',
  cardHolder: 'Uzcard / Humo (любой банк Узбекистана)',
  premium3Uzs: 175000,
  premium6Uzs: 245000,
  premium12Uzs: 395000,
  autoConfirmEnabled: false,
  paynetEnabled: true,
  paynetFeePct: 3,
  paynetTtlMinutes: 10,
  paynetMinCashUzs: 5000,
  paynetTarget: ''
};

let starsAmount = 100;
let userBalanceUzs = 0;
let pendingOrder = null;
let orderPollTimer = null;
let activePaynetTopup = null;
let paynetTimerInterval = null;
let paynetPollInterval = null;
let cxQrPollTimer = null;
let cachedCxStatus = null;
let recipientPreviewTimer = null;
let recipientPreviewSeq = 0;
let lastRecipientPreview = null;
let cachedProfitStats = null;
let selectedProfitPeriod = 'today';
let cachedLowTonThreshold = 5;

function formatUiItemDesc(type, amount, short = false) {
  if (type === 'stars') return short ? `${amount} ★` : `${amount} Stars`;
  return `Premium ${amount} мес.`;
}

// ===== Инициализация =====
document.addEventListener('DOMContentLoaded', () => {
  initApp();
});

async function initApp() {
  const currentTgId = tg?.initDataUnsafe?.user?.id;
  const recipientInput = document.getElementById('recipientInput');

  if (tg?.initDataUnsafe?.user) {
    const user = tg.initDataUnsafe.user;
    const nameEl = document.getElementById('userName');
    if (nameEl) nameEl.textContent = user.first_name || 'Клиент';

    if (recipientInput && user.username) {
      recipientInput.value = user.username;
      fetchRecipientPreview(user.username);
    }
  }

  if (recipientInput) {
    recipientInput.addEventListener('input', () => {
      if (recipientInput.value.startsWith('@')) {
        recipientInput.value = recipientInput.value.replace(/^@+/, '');
      }
      scheduleRecipientPreview(recipientInput.value);
    });
  }

  const fallbackAdmins = [6533711641, 5379376281];
  const adminBadgeEl = document.getElementById('adminIdBadge');
  if (adminBadgeEl && currentTgId) {
    adminBadgeEl.textContent = `Admin #${currentTgId}`;
  }

  // Проверяем статус администратора и активные заказы пользователя
  try {
    const userData = await API.getUser();
    if (userData.isAdmin || fallbackAdmins.includes(Number(currentTgId))) {
      const adminBtn = document.getElementById('adminTabBtn');
      if (adminBtn) adminBtn.style.display = 'flex';
    }
    userBalanceUzs = Number(userData.balanceUzs ?? userData.user?.balance_uzs ?? 0);
    const activeTopups = Array.isArray(userData.activeTopups) ? userData.activeTopups : [];
    activePaynetTopup = activeTopups.length > 0 ? activeTopups[0] : null;
    renderUserBalanceUI();
    renderActiveOrderBanner(userData.activeOrders || []);
  } catch (e) {
    if (fallbackAdmins.includes(Number(currentTgId))) {
      const adminBtn = document.getElementById('adminTabBtn');
      if (adminBtn) adminBtn.style.display = 'flex';
    }
  }

  await loadCatalog();
  updateStarsCalc();
  renderUserBalanceUI();

  const autoConfirmSel = document.getElementById('settingAutoConfirmEnabled');
  if (autoConfirmSel) {
    autoConfirmSel.addEventListener('change', async () => {
      try {
        const val = autoConfirmSel.value === 'true';
        await API.updateAdminSettings({ autoConfirmEnabled: val });
        Helpers.haptic('success');
        Helpers.showToast(val ? 'Автооплата HUMO включена' : 'Включено ручное подтверждение');
        await loadCatalog();
      } catch (e) {
        Helpers.showToast('Ошибка переключения: ' + e.message);
      }
    });
  }
}

async function loadCatalog() {
  try {
    const data = await API.getCatalog();
    catalog = { ...catalog, ...data };
    applyCatalogToUI();
  } catch (err) {
    console.warn('Использованы базовые тарифы:', err.message);
    applyCatalogToUI();
  }
}

function applyCatalogToUI() {
  const rateBadge = document.getElementById('rateBadge');
  if (rateBadge) {
    rateBadge.textContent = `1 ★ = ${catalog.starPriceUzs} сум`;
  }

  const p3 = document.getElementById('prem3Price');
  const p6 = document.getElementById('prem6Price');
  const p12 = document.getElementById('prem12Price');

  if (p3) p3.textContent = Helpers.formatUzs(catalog.premium3Uzs);
  if (p6) p6.textContent = Helpers.formatUzs(catalog.premium6Uzs);
  if (p12) p12.textContent = Helpers.formatUzs(catalog.premium12Uzs);

  const pm3 = document.getElementById('prem3PerMonth');
  const pm6 = document.getElementById('prem6PerMonth');
  const pm12 = document.getElementById('prem12PerMonth');

  if (pm3) pm3.textContent = `~${Helpers.formatUzs(Math.round(catalog.premium3Uzs / 3))} / мес`;
  if (pm6) pm6.textContent = `~${Helpers.formatUzs(Math.round(catalog.premium6Uzs / 6))} / мес`;
  if (pm12) pm12.textContent = `~${Helpers.formatUzs(Math.round(catalog.premium12Uzs / 12))} / мес`;

  renderUserBalanceUI();
  updateStarsCalc();
}

function renderUserBalanceUI() {
  const chip = document.getElementById('headerBalanceChip');
  const text = document.getElementById('headerBalanceText');
  const modalBal = document.getElementById('paynetModalCurBalance');
  const balFormatted = Helpers.formatUzs(userBalanceUzs);

  if (text) text.textContent = balFormatted;
  if (modalBal) modalBal.textContent = balFormatted;
  if (chip) {
    const visible = Boolean(catalog.paynetEnabled || userBalanceUzs > 0);
    chip.style.display = visible ? 'inline-flex' : 'none';
  }
}

// ===== Калькулятор звёзд =====

function setStars(amount) {
  Helpers.haptic('light');
  starsAmount = Math.max(catalog.minStars, amount);
  const input = document.getElementById('starsAmountInput');
  if (input) input.value = starsAmount;

  document.querySelectorAll('.preset-pill').forEach(btn => {
    const btnVal = parseInt(btn.textContent.replace(/\s+/g, ''), 10);
    btn.classList.toggle('active', btnVal === amount);
  });

  updateStarsCalc();
}

function adjustStars(diff) {
  Helpers.haptic('light');
  starsAmount = Math.max(catalog.minStars, starsAmount + diff);
  const input = document.getElementById('starsAmountInput');
  if (input) input.value = starsAmount;

  document.querySelectorAll('.preset-pill').forEach(btn => {
    const btnVal = parseInt(btn.textContent.replace(/\s+/g, ''), 10);
    btn.classList.toggle('active', btnVal === starsAmount);
  });

  updateStarsCalc();
}

function onStarsInputChange() {
  const input = document.getElementById('starsAmountInput');
  if (!input) return;

  let val = parseInt(input.value, 10);
  if (isNaN(val) || val < 1) val = catalog.minStars;
  starsAmount = val;

  document.querySelectorAll('.preset-pill').forEach(btn => {
    const btnVal = parseInt(btn.textContent.replace(/\s+/g, ''), 10);
    btn.classList.toggle('active', btnVal === starsAmount);
  });

  updateStarsCalc();
}

function updateStarsCalc() {
  const price = starsAmount * catalog.starPriceUzs;
  const priceEl = document.getElementById('starsPriceText');
  if (priceEl) {
    priceEl.textContent = Helpers.formatUzs(price);
  }
}

function getRecipient() {
  const input = document.getElementById('recipientInput');
  let val = input ? input.value.trim() : '';
  val = val.replace(/^@+/, '');
  return val;
}

// ===== Предпросмотр получателя (@username) =====

function scheduleRecipientPreview(rawVal) {
  if (recipientPreviewTimer) clearTimeout(recipientPreviewTimer);
  const clean = String(rawVal || '').trim().replace(/^@+/, '');
  if (!clean) {
    lastRecipientPreview = null;
    renderRecipientPreview(null);
    return;
  }
  if (clean.length < 4) {
    lastRecipientPreview = null;
    renderRecipientPreview({
      status: 'too_short',
      valid: false,
      username: '@' + clean,
      displayName: '@' + clean,
      reason: 'Введите минимум 4 символа @username'
    });
    return;
  }
  recipientPreviewTimer = setTimeout(() => {
    fetchRecipientPreview(clean);
  }, 450);
}

async function fetchRecipientPreview(rawVal) {
  const clean = String(rawVal || '').trim().replace(/^@+/, '');
  const seq = ++recipientPreviewSeq;
  if (!clean || clean.length < 4) {
    lastRecipientPreview = null;
    renderRecipientPreview(null);
    return null;
  }

  renderRecipientPreview({ loading: true, username: '@' + clean });

  try {
    const data = await API.getRecipientPreview(clean);
    if (seq !== recipientPreviewSeq) return null;

    // Если это сам текущий пользователь и в t.me скрыто фото, подставляем данные из WebApp initDataUnsafe
    const selfUser = tg?.initDataUnsafe?.user;
    if (data && data.valid && selfUser?.username && selfUser.username.toLowerCase() === clean.toLowerCase()) {
      if (!data.avatarUrl && selfUser.photo_url) data.avatarUrl = selfUser.photo_url;
      if ((!data.displayName || data.displayName === '@' + clean) && selfUser.first_name) {
        data.displayName = [selfUser.first_name, selfUser.last_name].filter(Boolean).join(' ');
      }
      if (data.status === 'unverified') {
        data.status = 'ok';
        data.warning = false;
        delete data.reason;
      }
    }

    lastRecipientPreview = data;
    renderRecipientPreview(data);
    return data;
  } catch (e) {
    if (seq !== recipientPreviewSeq) return null;
    const fallback = { valid: true, status: 'lookup_unavailable', username: '@' + clean, displayName: '@' + clean };
    lastRecipientPreview = fallback;
    renderRecipientPreview(null);
    return fallback;
  }
}

function getInitials(name, username) {
  const src = String(name || username || '?').replace(/^@+/, '').trim();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return src.slice(0, 2).toUpperCase() || '?';
}

function renderRecipientPreview(data) {
  const box = document.getElementById('recipientPreviewBox');
  if (!box) return;

  if (!data || data.status === 'lookup_unavailable') {
    box.style.display = 'none';
    box.innerHTML = '';
    return;
  }

  box.style.display = 'flex';
  if (data.loading) {
    box.className = 'recipient-preview-card state-loading';
    box.innerHTML = `
      <div class="recipient-avatar-fallback">...</div>
      <div class="recipient-preview-info">
        <div class="recipient-preview-name">Поиск ${escapeHtmlSafe(data.username)}...</div>
        <div class="recipient-preview-sub">Проверяем аккаунт в Telegram</div>
      </div>
    `;
    return;
  }

  const initials = escapeHtmlSafe(getInitials(data.displayName, data.username));
  const avatarHtml = data.avatarUrl
    ? `<div class="recipient-avatar-wrap">
         <img src="${escapeHtmlSafe(data.avatarUrl)}" alt="" class="recipient-avatar-img" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';">
         <div class="recipient-avatar-fallback" style="display:none;">${initials}</div>
       </div>`
    : `<div class="recipient-avatar-fallback">${initials}</div>`;

  if (data.valid && data.warning) {
    box.className = 'recipient-preview-card state-soft-warn';
    box.innerHTML = `
      ${avatarHtml}
      <div class="recipient-preview-info">
        <div class="recipient-preview-name">${escapeHtmlSafe(data.displayName || data.username)}</div>
        <div class="recipient-preview-sub soft-warn">${escapeHtmlSafe(data.reason || 'Проверьте @username')}</div>
      </div>
      <span class="status-badge-clean pending">Проверьте</span>
    `;
  } else if (data.valid) {
    box.className = 'recipient-preview-card state-ok';
    box.innerHTML = `
      ${avatarHtml}
      <div class="recipient-preview-info">
        <div class="recipient-preview-name">${escapeHtmlSafe(data.displayName || data.username)}</div>
        <div class="recipient-preview-sub">${escapeHtmlSafe(data.username)}</div>
      </div>
      <span class="status-badge-clean confirmed">Найден</span>
    `;
  } else {
    box.className = 'recipient-preview-card state-warn';
    box.innerHTML = `
      ${avatarHtml}
      <div class="recipient-preview-info">
        <div class="recipient-preview-name">${escapeHtmlSafe(data.displayName || data.username)}</div>
        <div class="recipient-preview-sub warn">${escapeHtmlSafe(data.reason || 'Проверьте @username')}</div>
      </div>
      <span class="status-badge-clean rejected">Ошибка</span>
    `;
  }
}

function validateRecipientForCheckout(recipient) {
  if (!recipient) {
    Helpers.haptic('error');
    Helpers.showToast('Укажите @username получателя');
    const input = document.getElementById('recipientInput');
    if (input) input.focus();
    return false;
  }
  if (recipient.length < 4) {
    Helpers.haptic('error');
    Helpers.showToast('Username должен содержать от 4 символов');
    return false;
  }
  if (
    lastRecipientPreview &&
    lastRecipientPreview.username &&
    lastRecipientPreview.username.toLowerCase() === ('@' + recipient.toLowerCase()) &&
    lastRecipientPreview.valid === false
  ) {
    Helpers.haptic('error');
    Helpers.showToast(lastRecipientPreview.reason || 'Укажите корректный личный @username');
    const input = document.getElementById('recipientInput');
    if (input) input.focus();
    return false;
  }
  return true;
}

// ===== Чекаут =====

async function preparePendingOrderFromServer(useBalance = false) {
  if (!pendingOrder) return;
  pendingOrder.useBalance = Boolean(useBalance);
  try {
    const prep = await API.prepareOrder({
      recipientUsername: pendingOrder.recipient,
      type: pendingOrder.type,
      amount: pendingOrder.amount,
      useBalance: pendingOrder.useBalance
    });
    if (prep && prep.order) {
      pendingOrder.id = prep.order.id;
      pendingOrder.priceUzs = prep.order.priceUzs;
      pendingOrder.balanceUsedUzs = Number(prep.order.balanceUsedUzs || 0);
      pendingOrder.totalPriceUzs = Number(prep.order.totalPriceUzs || prep.order.priceUzs);
      pendingOrder.autoConfirm = Boolean(prep.autoConfirm);
    }
  } catch (err) {
    console.warn('Fallback локальной суммы (prepareOrder):', err.message);
  }
}

async function startCheckoutFlow(type, amount, fallbackPrice, itemDesc, recipient) {
  const recipientDisplay = '@' + String(recipient || '').trim().replace(/^@+/, '');
  pendingOrder = {
    id: null,
    type,
    amount,
    baseOrderPrice: fallbackPrice,
    priceUzs: fallbackPrice,
    totalPriceUzs: fallbackPrice,
    balanceUsedUzs: 0,
    useBalance: false,
    itemDesc,
    recipient: recipientDisplay,
    autoConfirm: Boolean(catalog.autoConfirmEnabled)
  };

  await preparePendingOrderFromServer(false);
  showCheckoutModal();
}

function openStarsCheckout() {
  const recipient = getRecipient();
  if (!validateRecipientForCheckout(recipient)) return;

  if (starsAmount < catalog.minStars) {
    Helpers.showToast(`Минимальный заказ: ${catalog.minStars} звёзд`);
    return;
  }

  const price = starsAmount * catalog.starPriceUzs;
  startCheckoutFlow('stars', starsAmount, price, `${starsAmount} Telegram Stars`, recipient);
}

function openPremiumCheckout(months) {
  const recipient = getRecipient();
  if (!validateRecipientForCheckout(recipient)) return;

  let price = catalog.premium3Uzs;
  if (months === 6) price = catalog.premium6Uzs;
  if (months === 12) price = catalog.premium12Uzs;

  startCheckoutFlow('premium', months, price, `Telegram Premium на ${months} мес.`, recipient);
}

function updateCheckoutAmountsAndBalanceUI() {
  if (!pendingOrder) return;
  document.getElementById('modalPrice').textContent = Helpers.formatUzs(pendingOrder.priceUzs);

  const autoBanner = document.getElementById('autoPayNotice');
  const autoSumEl = document.getElementById('autoPayExactSum');
  if (autoBanner) {
    if (pendingOrder.autoConfirm) {
      autoBanner.style.display = 'block';
      if (autoSumEl) autoSumEl.textContent = Helpers.formatUzs(pendingOrder.priceUzs);
    } else {
      autoBanner.style.display = 'none';
    }
  }

  const box = document.getElementById('balanceCheckoutBox');
  const fullBox = document.getElementById('balanceCheckoutFull');
  const partialBox = document.getElementById('balanceCheckoutPartial');
  const fullAvailEl = document.getElementById('balanceCheckoutAvailFull');
  const payBalBtn = document.getElementById('payWithBalanceBtn');
  const partialCheck = document.getElementById('usePartialBalanceCheck');
  const partialLabel = document.getElementById('balancePartialLabel');
  const paynetAltBtn = document.getElementById('checkoutPaynetAltBtn');

  const baseNeed = Number(pendingOrder.baseOrderPrice || pendingOrder.priceUzs);
  const canPartialAmount = Math.min(userBalanceUzs, Math.max(0, baseNeed - 1000));

  if (box) {
    if (userBalanceUzs >= baseNeed) {
      box.style.display = 'block';
      if (fullBox) fullBox.style.display = 'block';
      if (partialBox) partialBox.style.display = 'none';
      if (fullAvailEl) fullAvailEl.textContent = Helpers.formatUzs(userBalanceUzs);
      if (payBalBtn) payBalBtn.innerHTML = `<span>⚡ Оплатить с баланса (${Helpers.formatUzs(baseNeed)})</span>`;
    } else if (userBalanceUzs > 0 && canPartialAmount > 0) {
      box.style.display = 'block';
      if (fullBox) fullBox.style.display = 'none';
      if (partialBox) partialBox.style.display = 'block';
      if (partialCheck) partialCheck.checked = Boolean(pendingOrder.useBalance);
      if (partialLabel) {
        partialLabel.textContent = `Списать с баланса (-${Helpers.formatUzs(canPartialAmount)}) и доплатить картой`;
      }
    } else {
      box.style.display = 'none';
    }
  }

  if (paynetAltBtn) {
    paynetAltBtn.style.display = (catalog.paynetEnabled && userBalanceUzs < baseNeed) ? 'block' : 'none';
  }
}

function showCheckoutModal() {
  Helpers.haptic('medium');

  document.getElementById('modalItemDesc').textContent = pendingOrder.itemDesc;
  document.getElementById('modalRecipient').textContent = pendingOrder.recipient;
  const cleanCard = String(catalog.cardNumber || '').replace(/\s+/g, '');
  document.getElementById('modalCardNumber').textContent = cleanCard
    ? Helpers.formatCardNumber(cleanCard)
    : 'Карта ещё не указана (добавьте в Админке)';
  document.getElementById('modalCardHolder').textContent = catalog.cardHolder;
  document.getElementById('senderCommentInput').value = '';

  updateCheckoutAmountsAndBalanceUI();

  const modal = document.getElementById('checkoutModal');
  if (modal) modal.classList.add('show');

  if (pendingOrder.id && pendingOrder.autoConfirm) {
    startOrderStatusPolling(pendingOrder.id);
  }
}

async function togglePartialBalance() {
  const checked = Boolean(document.getElementById('usePartialBalanceCheck')?.checked);
  if (!pendingOrder) return;
  Helpers.haptic('light');
  await preparePendingOrderFromServer(checked);
  updateCheckoutAmountsAndBalanceUI();
  if (pendingOrder.id && pendingOrder.autoConfirm) {
    startOrderStatusPolling(pendingOrder.id);
  }
}

async function submitBalanceOrderPayment() {
  if (!pendingOrder) return;
  const btn = document.getElementById('payWithBalanceBtn');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span>⚡ Оплата с баланса...</span>';
  }

  try {
    const res = await API.payOrderWithBalance({
      recipientUsername: pendingOrder.recipient,
      type: pendingOrder.type,
      amount: pendingOrder.amount
    });

    if (typeof res.newBalanceUzs === 'number') {
      userBalanceUzs = res.newBalanceUzs;
      renderUserBalanceUI();
    }

    stopOrderStatusPolling();
    showSuccessState({
      id: res.order.id,
      itemDescription: res.order.itemDescription || pendingOrder.itemDesc,
      recipientUsername: res.order.recipientUsername || pendingOrder.recipient,
      priceUzs: res.order.priceUzs || pendingOrder.baseOrderPrice,
      deliveryState: res.deliveryState || res.order.status || 'paid_processing'
    });
    refreshActiveBannerFromServer();
  } catch (err) {
    Helpers.haptic('error');
    Helpers.showToast(err.message || 'Ошибка оплаты с баланса');
    updateCheckoutAmountsAndBalanceUI();
  } finally {
    if (btn) btn.disabled = false;
  }
}

function switchCheckoutToPaynet() {
  const needBase = pendingOrder ? Math.max(0, Number(pendingOrder.baseOrderPrice || pendingOrder.priceUzs) - userBalanceUzs) : 0;
  const feePct = Number(catalog.paynetFeePct ?? 3);
  const minCash = Number(catalog.paynetMinCashUzs || 5000);
  const suggestedCash = needBase > 0
    ? Math.max(minCash, Math.ceil((needBase / (1 - feePct / 100)) / 1000) * 1000)
    : Math.max(minCash, 20000);
  closeCheckout();
  openPaynetModal(suggestedCash);
}

function stopOrderStatusPolling() {
  if (orderPollTimer) {
    clearInterval(orderPollTimer);
    orderPollTimer = null;
  }
}

function escapeHtmlSafe(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderActiveOrderBanner(activeOrders) {
  const banner = document.getElementById('activeOrderBanner');
  if (!banner) return;

  const list = Array.isArray(activeOrders) ? activeOrders : [];
  if (list.length === 0) {
    banner.style.display = 'none';
    banner.innerHTML = '';
    return;
  }

  // Приоритет отдаём заказам, по которым оплата уже точно получена ('paid_processing')
  const top = list[0];
  const itemDesc = formatUiItemDesc(top.type, top.amount, true);
  const recLabel = top.recipient_username;
  const extraCount = list.length > 1 ? ` <span style="opacity:0.7;">(+ ещё ${list.length - 1})</span>` : '';
  const isPaid = top.status === 'paid_processing';

  banner.className = `active-order-banner ${isPaid ? 'state-paid' : 'state-pending'}`;
  banner.style.display = 'block';

  if (isPaid) {
    banner.innerHTML = `
      <div class="active-banner-top">
        <div class="active-banner-title">
          <span class="banner-pulse-dot"></span>
          <span>Оплата получена · Заказ #${escapeHtmlSafe(top.id)}${extraCount}</span>
        </div>
        <span class="active-banner-link">Открыть ›</span>
      </div>
      <div class="active-banner-desc">
        Платёж принят! Администратор уже оформляет <strong>${escapeHtmlSafe(itemDesc)}</strong> для <strong>${escapeHtmlSafe(recLabel)}</strong>. Скоро заказ будет отправлен — ожидайте!
      </div>
    `;
  } else {
    banner.innerHTML = `
      <div class="active-banner-top">
        <div class="active-banner-title">
          <span class="banner-pulse-dot"></span>
          <span>Заказ #${escapeHtmlSafe(top.id)} в работе${extraCount}</span>
        </div>
        <span class="active-banner-link">Открыть ›</span>
      </div>
      <div class="active-banner-desc">
        Проверяем поступление оплаты за <strong>${escapeHtmlSafe(itemDesc)}</strong> (${escapeHtmlSafe(recLabel)}). Как только подтвердится, заказ будет отправлен — ожидайте!
      </div>
    `;
  }
}

async function refreshActiveBannerFromServer() {
  try {
    const userData = await API.getUser();
    userBalanceUzs = Number(userData.balanceUzs ?? userData.user?.balance_uzs ?? 0);
    const activeTopups = Array.isArray(userData.activeTopups) ? userData.activeTopups : [];
    activePaynetTopup = activeTopups.length > 0 ? activeTopups[0] : null;
    renderUserBalanceUI();
    renderActiveOrderBanner(userData.activeOrders || []);
  } catch (e) {}
}

let lastPolledStatus = '';

function startOrderStatusPolling(orderId) {
  stopOrderStatusPolling();
  lastPolledStatus = '';
  orderPollTimer = setInterval(async () => {
    try {
      const st = await API.getOrderStatus(orderId);
      if (!st || st.status === lastPolledStatus) return;

      if (st.status === 'confirmed') {
        lastPolledStatus = 'confirmed';
        stopOrderStatusPolling();
        showSuccessState({
          id: st.id,
          itemDescription: pendingOrder?.itemDesc || 'Ваш заказ',
          recipientUsername: pendingOrder?.recipient || '',
          priceUzs: st.priceUzs || pendingOrder?.priceUzs || 0,
          deliveryState: 'confirmed'
        });
        refreshActiveBannerFromServer();
      } else if (st.status === 'paid_processing') {
        lastPolledStatus = 'paid_processing';
        showSuccessState({
          id: st.id,
          itemDescription: pendingOrder?.itemDesc || 'Ваш заказ',
          recipientUsername: pendingOrder?.recipient || '',
          priceUzs: st.priceUzs || pendingOrder?.priceUzs || 0,
          deliveryState: 'paid_processing'
        });
        refreshActiveBannerFromServer();
      }
    } catch (e) {
      // Тихо игнорируем временный сетевой сбой поллинга
    }
  }, 3500);
}

function showSuccessState({ id, itemDescription, recipientUsername, priceUzs, deliveryState, autoConfirmed }) {
  const checkoutModal = document.getElementById('checkoutModal');
  if (checkoutModal) checkoutModal.classList.remove('show');

  document.getElementById('successOrderId').textContent = '#' + id;
  document.getElementById('successItem').textContent = itemDescription;
  document.getElementById('successRecipient').textContent = recipientUsername;
  document.getElementById('successPrice').textContent = Helpers.formatUzs(priceUzs);

  const titleEl = document.getElementById('successTitle');
  const descEl = document.getElementById('successDescription');
  const noticeEl = document.getElementById('successNotice');

  const state = deliveryState || (autoConfirmed ? 'confirmed' : 'pending');

  if (state === 'confirmed') {
    if (titleEl) titleEl.textContent = '✅ Оплата получена! Заказ выполнен';
    if (descEl) {
      descEl.innerHTML = `Заказ <span class="order-mono-id">#${escapeHtmlSafe(id)}</span> подтверждён автоматически — товар отправлен!`;
    }
    if (noticeEl) noticeEl.textContent = 'Чек и статус уже отправлены вам в чат бота.';
  } else if (state === 'paid_processing') {
    if (titleEl) titleEl.textContent = '✅ Оплата получена! Заказ выполняется';
    if (descEl) {
      descEl.innerHTML = `Платёж по заказу <span class="order-mono-id">#${escapeHtmlSafe(id)}</span> принят. Администратор уже оформляет отправку — ожидайте!`;
    }
    if (noticeEl) noticeEl.textContent = 'Если администратор сейчас занят, отправка может занять немного времени. Статус всегда виден сверху в магазине.';
  } else {
    if (titleEl) titleEl.textContent = '⏳ Заказ передан на проверку';
    if (descEl) {
      descEl.innerHTML = `Номер заказа <span class="order-mono-id">#${escapeHtmlSafe(id)}</span>. Оплата проверяется, администратор скоро выдаст заказ.`;
    }
    if (noticeEl) noticeEl.textContent = 'Как только поступление подтвердится, товар будет отправлен, а статус обновится сверху.';
  }

  const successModal = document.getElementById('successModal');
  if (successModal) successModal.classList.add('show');
  Helpers.haptic('success');
}

function closeCheckout() {
  stopOrderStatusPolling();
  const modal = document.getElementById('checkoutModal');
  if (modal) modal.classList.remove('show');
  pendingOrder = null;
}

function copyCardNumber() {
  const cleanCard = String(catalog.cardNumber || '').replace(/\s+/g, '');
  if (!cleanCard) {
    return Helpers.showToast('Карта ещё не указана в настройках');
  }
  Helpers.copyText(cleanCard, 'Номер карты скопирован');
}

function copyOrderPrice() {
  if (!pendingOrder) return;
  Helpers.copyText(String(pendingOrder.priceUzs), `Сумма ${Helpers.formatUzs(pendingOrder.priceUzs)} скопирована`);
}

async function submitPayment() {
  if (!pendingOrder) return;

  const btn = document.getElementById('confirmPayBtn');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span>Проверка...</span>';
  }

  const senderComment = document.getElementById('senderCommentInput')?.value?.trim() || '';

  try {
    let res;
    if (pendingOrder.id) {
      res = await API.markOrderPaid(pendingOrder.id, senderComment);
      res.order = {
        ...res.order,
        itemDescription: pendingOrder.itemDesc,
        priceUzs: res.order.price_uzs || pendingOrder.priceUzs,
        recipientUsername: res.order.recipient_username || pendingOrder.recipient
      };
    } else {
      res = await API.createOrder({
        recipientUsername: pendingOrder.recipient,
        type: pendingOrder.type,
        amount: pendingOrder.amount,
        senderComment
      });
    }

    const status = res.alreadyConfirmed ? 'confirmed' : (res.order?.status || 'pending');
    showSuccessState({
      id: res.order.id,
      itemDescription: res.order.itemDescription,
      recipientUsername: res.order.recipientUsername,
      priceUzs: res.order.priceUzs,
      deliveryState: status
    });

    refreshActiveBannerFromServer();

    if (status !== 'confirmed' && pendingOrder.autoConfirm) {
      startOrderStatusPolling(res.order.id);
    } else {
      stopOrderStatusPolling();
    }

  } catch (err) {
    Helpers.haptic('error');
    Helpers.showToast(err.message || 'Ошибка оформления заказа');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<span>Я оплатил</span>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="20 6 9 17 4 12"></polyline>
        </svg>`;
    }
  }
}

function closeSuccessModal() {
  stopOrderStatusPolling();
  pendingOrder = null;
  const modal = document.getElementById('successModal');
  if (modal) modal.classList.remove('show');
  switchTab('orders');
}

// ===== Пополнение баланса наличными через Paynet (таймер 10 минут) =====

function stopPaynetTimers() {
  if (paynetTimerInterval) {
    clearInterval(paynetTimerInterval);
    paynetTimerInterval = null;
  }
  if (paynetPollInterval) {
    clearInterval(paynetPollInterval);
    paynetPollInterval = null;
  }
}

function setPaynetView(mode) {
  const createView = document.getElementById('paynetCreateView');
  const activeView = document.getElementById('paynetActiveView');
  const successView = document.getElementById('paynetSuccessView');
  if (createView) createView.style.display = mode === 'create' ? 'block' : 'none';
  if (activeView) activeView.style.display = mode === 'active' ? 'block' : 'none';
  if (successView) successView.style.display = mode === 'success' ? 'block' : 'none';
}

async function openPaynetModal(prefillCash = null) {
  Helpers.haptic('light');
  renderUserBalanceUI();

  const busyBox = document.getElementById('paynetBusyAlert');
  if (busyBox) busyBox.style.display = 'none';

  const modal = document.getElementById('paynetModal');
  if (modal) modal.classList.add('show');

  // Подтягиваем актуальный статус, если есть активная заявка в работе
  try {
    const u = await API.getUser();
    userBalanceUzs = Number(u.balanceUzs ?? u.user?.balance_uzs ?? userBalanceUzs);
    const activeTopups = Array.isArray(u.activeTopups) ? u.activeTopups : [];
    activePaynetTopup = activeTopups.length > 0 ? activeTopups[0] : null;
    renderUserBalanceUI();
  } catch (e) {}

  if (!prefillCash && activePaynetTopup && (activePaynetTopup.status === 'awaiting_payment' || activePaynetTopup.status === 'pending')) {
    const expMs = Date.parse(activePaynetTopup.expires_at);
    if (activePaynetTopup.status === 'pending' || (!isNaN(expMs) && expMs > Date.now())) {
      showActivePaynetTopup(activePaynetTopup);
      return;
    }
  }

  stopPaynetTimers();
  setPaynetView('create');
  const minCash = Number(catalog.paynetMinCashUzs || 5000);
  const targetCash = prefillCash ? Math.max(minCash, Math.ceil(Number(prefillCash) / 1000) * 1000) : Math.max(minCash, 20000);
  setPaynetCash(targetCash);
}

function closePaynetModal() {
  stopPaynetTimers();
  const modal = document.getElementById('paynetModal');
  if (modal) modal.classList.remove('show');
}

function setPaynetCash(cash) {
  const input = document.getElementById('paynetCashInput');
  if (input) input.value = String(cash);
  document.querySelectorAll('.paynet-preset-pill').forEach(btn => {
    const val = parseInt(btn.textContent.replace(/\s+/g, ''), 10);
    btn.classList.toggle('active', val === Number(cash));
  });
  const busyBox = document.getElementById('paynetBusyAlert');
  if (busyBox) busyBox.style.display = 'none';
  updatePaynetPreview();
}

function updatePaynetPreview() {
  const input = document.getElementById('paynetCashInput');
  const raw = Math.max(0, Math.round(Number(input?.value || 0)));
  const feePct = Number(catalog.paynetFeePct ?? 3);
  const net = Math.round(raw * (1 - feePct / 100));
  const fee = Math.max(0, raw - net);

  const cEl = document.getElementById('paynetPrevCash');
  const flEl = document.getElementById('paynetPrevFeePctLabel');
  const fEl = document.getElementById('paynetPrevFee');
  const nEl = document.getElementById('paynetPrevNet');
  const btn = document.getElementById('paynetCreateBtn');

  if (cEl) cEl.textContent = Helpers.formatUzs(raw);
  if (flEl) flEl.textContent = String(feePct);
  if (fEl) fEl.textContent = `-${Helpers.formatUzs(fee)}`;
  if (nEl) nEl.textContent = Helpers.formatUzs(net);
  if (btn) {
    const ttl = Number(catalog.paynetTtlMinutes || 10);
    btn.innerHTML = `<span>Получить карту (таймер ${ttl} мин)</span>`;
  }

  document.querySelectorAll('.paynet-preset-pill').forEach(b => {
    const val = parseInt(b.textContent.replace(/\s+/g, ''), 10);
    b.classList.toggle('active', val === raw);
  });
}

async function submitCreatePaynetTopup(overrideCash = null) {
  const input = document.getElementById('paynetCashInput');
  const cashAmount = Math.round(Number(overrideCash || input?.value || 0));
  const minCash = Number(catalog.paynetMinCashUzs || 5000);

  if (!Number.isFinite(cashAmount) || cashAmount < minCash) {
    Helpers.haptic('error');
    return Helpers.showToast(`Минимальная сумма: ${Helpers.formatUzs(minCash)}`);
  }
  if (cashAmount % 1000 !== 0) {
    Helpers.haptic('error');
    return Helpers.showToast('Сумма для терминала должна быть кратна 1 000 сум');
  }

  const btn = document.getElementById('paynetCreateBtn');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span>⏳ Выдача реквизитов...</span>';
  }

  try {
    const res = await API.createPaynetTopup(cashAmount);
    if (res && res.topup) {
      activePaynetTopup = res.topup;
      Helpers.haptic('medium');
      showActivePaynetTopup(res.topup);
    }
  } catch (err) {
    Helpers.haptic('error');
    if (err.data && err.data.code === 'SUM_BUSY') {
      const busyBox = document.getElementById('paynetBusyAlert');
      const busyText = document.getElementById('paynetBusyText');
      const sugWrap = document.getElementById('paynetBusySuggestions');
      const mins = Math.ceil(Number(err.data.retryAfterSec || 120) / 60);
      if (busyText) {
        busyText.textContent = `Сумма ${Helpers.formatUzs(cashAmount)} сейчас занята другим пополнением (освободится через ~${mins} мин). Выберите другую сумму или подождите:`;
      }
      if (sugWrap) {
        const list = Array.isArray(err.data.suggestedAmounts) ? err.data.suggestedAmounts : [];
        sugWrap.innerHTML = list.map(s => `
          <button type="button" class="budget-pill" style="flex:0 0 auto; padding:7px 11px;" onclick="setPaynetCash(${s.cashAmount}); submitCreatePaynetTopup(${s.cashAmount});">
            Внести ${Helpers.formatUzs(s.cashAmount)}
          </button>
        `).join('');
      }
      if (busyBox) busyBox.style.display = 'block';
    } else {
      Helpers.showToast(err.message || 'Не удалось создать заявку Paynet');
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      updatePaynetPreview();
    }
  }
}

function showActivePaynetTopup(topup) {
  activePaynetTopup = topup;
  setPaynetView('active');

  const rawTarget = String(topup.paynet_target || topup.paynetTarget || topup.card_number || catalog.cardNumber || '');
  const formattedTarget = /^\d{16}$/.test(rawTarget.replace(/\s+/g, ''))
    ? Helpers.formatCardNumber(rawTarget)
    : rawTarget;

  const cashEl = document.getElementById('paynetActiveCash');
  const expEl = document.getElementById('paynetActiveExpected');
  const targEl = document.getElementById('paynetActiveTarget');
  if (cashEl) cashEl.textContent = Helpers.formatUzs(topup.cash_amount_uzs || topup.cashAmountUzs);
  if (expEl) expEl.textContent = Helpers.formatUzs(topup.expected_card_uzs || topup.expectedCardUzs);
  if (targEl) targEl.textContent = formattedTarget;

  const cancelBtn = document.getElementById('paynetCancelBtn');
  if (cancelBtn) cancelBtn.style.display = topup.status === 'awaiting_payment' ? 'flex' : 'none';

  startPaynetCountdownAndPolling(topup);
}

function startPaynetCountdownAndPolling(topup) {
  stopPaynetTimers();

  const banner = document.getElementById('paynetTimerBanner');
  const label = document.getElementById('paynetTimerLabel');
  const clock = document.getElementById('paynetTimerCountdown');
  const expMs = Date.parse(topup.expires_at);

  const tickTimer = () => {
    if (activePaynetTopup?.status === 'pending') {
      if (banner) banner.classList.remove('expired');
      if (label) label.textContent = '⏳ Проверяем поступление платежа...';
      if (clock) clock.textContent = 'Проверка';
      return;
    }
    const leftSec = Math.max(0, Math.floor((expMs - Date.now()) / 1000));
    const mm = String(Math.floor(leftSec / 60)).padStart(2, '0');
    const ss = String(leftSec % 60).padStart(2, '0');
    if (clock) clock.textContent = `${mm}:${ss}`;
    if (leftSec <= 0) {
      if (banner) banner.classList.add('expired');
      if (label) label.textContent = '⚠️ Время истекло — если внёсли деньги, нажмите ниже';
    } else {
      if (banner) banner.classList.remove('expired');
      if (label) label.textContent = '⏳ Реквизиты действуют';
    }
  };

  tickTimer();
  paynetTimerInterval = setInterval(tickTimer, 1000);

  paynetPollInterval = setInterval(async () => {
    if (!activePaynetTopup?.id) return;
    try {
      const st = await API.getTopupStatus(activePaynetTopup.id);
      if (st.status === 'confirmed') {
        stopPaynetTimers();
        userBalanceUzs = Number(st.balanceUzs ?? userBalanceUzs);
        renderUserBalanceUI();
        activePaynetTopup = null;
        const credEl = document.getElementById('paynetSuccessCredited');
        const totEl = document.getElementById('paynetSuccessTotalBal');
        if (credEl) credEl.textContent = '+' + Helpers.formatUzs(st.creditedUzs || st.expectedCardUzs);
        if (totEl) totEl.textContent = Helpers.formatUzs(userBalanceUzs);
        setPaynetView('success');
        Helpers.haptic('success');
      } else if (st.status === 'rejected' || st.status === 'cancelled') {
        stopPaynetTimers();
        activePaynetTopup = null;
        Helpers.showToast(st.status === 'rejected' ? 'Заявка отклонена администратором' : 'Заявка отменена');
        setPaynetView('create');
      }
    } catch (e) {}
  }, 3000);
}

function copyPaynetTarget() {
  const txt = document.getElementById('paynetActiveTarget')?.textContent?.replace(/\s+/g, '') || '';
  if (txt) Helpers.copyText(txt, 'Реквизиты скопированы');
}

function copyPaynetCash() {
  if (!activePaynetTopup) return;
  const val = String(activePaynetTopup.cash_amount_uzs || activePaynetTopup.cashAmountUzs || '');
  if (val) Helpers.copyText(val, `Сумма ${Helpers.formatUzs(val)} скопирована`);
}

async function markPaynetPaid() {
  if (!activePaynetTopup?.id) return;
  const btn = document.getElementById('paynetMarkPaidBtn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span>⏳ Проверка...</span>'; }
  try {
    const res = await API.markPaynetTopupPaid(activePaynetTopup.id);
    if (res.alreadyConfirmed) {
      userBalanceUzs = Number(res.balanceUzs ?? userBalanceUzs);
      renderUserBalanceUI();
      stopPaynetTimers();
      activePaynetTopup = null;
      const credEl = document.getElementById('paynetSuccessCredited');
      const totEl = document.getElementById('paynetSuccessTotalBal');
      if (credEl) credEl.textContent = '+' + Helpers.formatUzs(res.topup?.credited_uzs || res.topup?.expected_card_uzs || 0);
      if (totEl) totEl.textContent = Helpers.formatUzs(userBalanceUzs);
      setPaynetView('success');
      return;
    }
    activePaynetTopup = res.topup;
    const cancelBtn = document.getElementById('paynetCancelBtn');
    if (cancelBtn) cancelBtn.style.display = 'none';
    Helpers.haptic('success');
    Helpers.showToast('Запрос передан на проверку! Как только деньги поступят — баланс обновится.');
  } catch (err) {
    Helpers.showToast(err.message || 'Ошибка проверки');
  } finally {
    if (btn) { btn.disabled = false; btn.innerHTML = '<span>Я уже внёс наличные</span>'; }
  }
}

async function cancelActivePaynetTopup() {
  if (!activePaynetTopup?.id) return;
  try {
    await API.cancelPaynetTopup(activePaynetTopup.id);
    stopPaynetTimers();
    activePaynetTopup = null;
    Helpers.showToast('Заявка отменена');
    setPaynetView('create');
  } catch (err) {
    Helpers.showToast(err.message || 'Не удалось отменить');
  }
}

// ===== Вкладки =====

function switchTab(tab) {
  if (tab === currentTab) return;
  Helpers.haptic('light');
  currentTab = tab;

  document.querySelectorAll('.segment-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });

  document.querySelectorAll('.tab-panel').forEach(panel => {
    panel.classList.toggle('active', panel.id === `tab-${tab}`);
  });

  const recSection = document.getElementById('recipientSection');
  if (recSection) {
    recSection.style.display = (tab === 'stars' || tab === 'premium') ? 'block' : 'none';
  }

  if (tab !== 'admin') {
    stopCxQrPolling();
  }

  if (tab === 'orders') {
    loadOrders();
  } else if (tab === 'admin') {
    loadAdminInfo();
  }
}

async function loadOrders() {
  const container = document.getElementById('ordersContainer');
  if (!container) return;

  container.innerHTML = '<div class="loader-wrap"><div class="clean-spinner"></div></div>';

  try {
    const data = await API.getOrders();
    const orders = data.orders || [];
    renderActiveOrderBanner(data.activeOrders || []);

    if (orders.length === 0) {
      container.innerHTML = `
        <div class="empty-state-box">
          <div class="empty-state-title">Заказов пока нет</div>
          <div class="empty-state-sub">Оформленные покупки появятся здесь</div>
        </div>
      `;
      return;
    }

    container.innerHTML = orders.map(o => {
      const itemDesc = formatUiItemDesc(o.type, o.amount, false);
      const rawRec = String(o.recipient_username || '');
      const safeRecAttr = escapeHtmlSafe(rawRec);
      const safeType = escapeHtmlSafe(o.type);
      return `
        <div class="order-entry">
          <div class="order-top">
            <span class="order-code">#${escapeHtmlSafe(o.id)}</span>
            ${Helpers.statusBadge(o.status)}
          </div>
          <div class="order-data-grid">
            <div>
              <span class="order-field-label">Товар</span>
              <div class="order-field-val">${itemDesc}</div>
            </div>
            <div>
              <span class="order-field-label">Сумма</span>
              <div class="order-field-val">${Helpers.formatUzs(o.price_uzs)}</div>
            </div>
            <div>
              <span class="order-field-label">Получатель</span>
              <div class="order-field-val text-accent">${safeRecAttr}</div>
            </div>
            <div>
              <span class="order-field-label">Дата</span>
              <div class="order-field-val">${Helpers.formatDate(o.created_at)}</div>
            </div>
          </div>
          <div class="order-footer-row" style="justify-content: flex-end; align-items:center; gap:8px;">
            <button type="button"
                    class="repeat-order-btn"
                    data-type="${safeType}"
                    data-amount="${Number(o.amount)}"
                    data-recipient="${safeRecAttr}"
                    onclick="repeatOrderFromBtn(this)">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="17 1 21 5 17 9"></polyline>
                <path d="M3 11V9a4 4 0 0 1 4-4h14"></path>
                <polyline points="7 23 3 19 7 15"></polyline>
                <path d="M21 13v2a4 4 0 0 1-4 4H3"></path>
              </svg>
              <span>Повторить заказ</span>
            </button>
          </div>
        </div>
      `;
    }).join('');

  } catch (err) {
    container.innerHTML = `
      <div class="empty-state-box">
        <div class="empty-state-title">Ошибка загрузки</div>
        <div class="empty-state-sub">Не удалось получить список заказов</div>
      </div>
    `;
  }
}

async function repeatOrderFromBtn(btn) {
  if (!btn) return;
  const type = btn.dataset.type || 'stars';
  const amount = Number(btn.dataset.amount || 100);
  const rawRecipient = String(btn.dataset.recipient || '').trim();
  Helpers.haptic('medium');

  const recipient = rawRecipient.replace(/^@+/, '');
  const input = document.getElementById('recipientInput');
  if (input && recipient) {
    input.value = recipient;
  }

  if (type === 'stars') {
    switchTab('stars');
    setStars(amount);
  } else {
    switchTab('premium');
  }

  if (recipient) {
    await fetchRecipientPreview(recipient);
  }

  if (type === 'stars') {
    openStarsCheckout();
  } else {
    openPremiumCheckout(amount);
  }
}


// ===== Панель управления (Admin) =====

async function loadAdminInfo() {
  const pendingContainer = document.getElementById('adminPendingOrdersList');
  if (pendingContainer) {
    pendingContainer.innerHTML = '<div class="loader-wrap"><div class="clean-spinner"></div></div>';
  }

  try {
    const data = await API.getAdminInfo();
    const { settings, stats, pendingOrders, profitStats, broadcastStats, walletBalance } = data;

    // Метрики
    const totalEl = document.getElementById('adminMetricTotal');
    const pendEl = document.getElementById('adminMetricPending');
    const revEl = document.getElementById('adminMetricRevenue');

    if (totalEl) totalEl.textContent = stats.total || 0;
    if (pendEl) pendEl.textContent = stats.pending || 0;
    if (revEl) revEl.textContent = Helpers.formatUzs(stats.revenue || 0);

    // Баланс TON и порог
    cachedLowTonThreshold = Number(settings.low_ton_threshold || 5);
    renderAdminTonBalance(walletBalance, cachedLowTonThreshold);

    // Статистика прибыли
    cachedProfitStats = profitStats || null;
    renderProfitStats();

    // База для рассылки
    renderBroadcastAudience(broadcastStats);

    // Поля настроек
    const sStar = document.getElementById('settingStarPrice');
    const sPrem3 = document.getElementById('settingPrem3');
    const sPrem6 = document.getElementById('settingPrem6');
    const sPrem12 = document.getElementById('settingPrem12');
    const sCard = document.getElementById('settingCardNumber');
    const sGroup = document.getElementById('settingOrdersGroup');
    const sCostStar = document.getElementById('settingCostStar');
    const sCostPrem3 = document.getElementById('settingCostPrem3');
    const sCostPrem6 = document.getElementById('settingCostPrem6');
    const sCostPrem12 = document.getElementById('settingCostPrem12');
    const sLowTon = document.getElementById('settingLowTonThreshold');

    if (sStar) sStar.value = settings.star_price_uzs || 220;
    if (sPrem3) sPrem3.value = settings.premium_3_uzs || 175000;
    if (sPrem6) sPrem6.value = settings.premium_6_uzs || 245000;
    if (sPrem12) sPrem12.value = settings.premium_12_uzs || 395000;
    if (sCard) sCard.value = settings.card_number || '';
    if (sGroup) sGroup.value = settings.orders_chat_id || '';
    if (sCostStar) sCostStar.value = settings.cost_star_uzs || 195;
    if (sCostPrem3) sCostPrem3.value = settings.cost_prem_3_uzs || 155000;
    if (sCostPrem6) sCostPrem6.value = settings.cost_prem_6_uzs || 207000;
    if (sCostPrem12) sCostPrem12.value = settings.cost_prem_12_uzs || 370000;
    if (sLowTon) sLowTon.value = settings.low_ton_threshold || 5;

    // Настройки Fragment
    const fragConfig = data.fragmentConfig || {};
    const fEnabled = document.getElementById('settingFragmentEnabled');
    const fPhone = document.getElementById('settingFragmentPhone');
    const fMnemonics = document.getElementById('settingFragmentMnemonics');
    const fApiKey = document.getElementById('settingFragmentApiKey');
    const fBadge = document.getElementById('fragmentStatusBadge');
    const fHint = document.getElementById('fragmentWalletAddrHint');
    const fCopyBtn = document.getElementById('copyTonMnemonicBtn');

    if (fEnabled) fEnabled.value = fragConfig.enabled ? 'true' : 'false';
    if (fPhone && fragConfig.phone) fPhone.value = fragConfig.phone;
    if (fMnemonics && fragConfig.mnemonics) fMnemonics.value = fragConfig.mnemonics;
    if (fApiKey && fragConfig.apiKey) fApiKey.value = fragConfig.apiKey;

    const liveWalletAddr = walletBalance?.address || fragConfig.walletAddress || '';
    if (fHint) {
      fHint.textContent = liveWalletAddr
        ? `Стандарт V5R1 (W5) · Кошелёк: ${liveWalletAddr}`
        : 'Стандарт V5R1 (W5). Нажмите «Сгенерировать 24 слова» — адрес W5 появится здесь.';
    }
    if (fCopyBtn) {
      fCopyBtn.style.display = (fragConfig.hasSeed || (fMnemonics?.value || '').trim().split(/\s+/).length >= 12) ? 'flex' : 'none';
    }

    if (fBadge) {
      if (fragConfig.hasToken || fragConfig.hasSeed) {
        fBadge.textContent = '✅ Авторизован';
        fBadge.className = 'status-badge-clean confirmed';
      } else {
        fBadge.textContent = '⚠️ Не авторизован';
        fBadge.className = 'status-badge-clean pending';
      }
    }

    // Статус CardXabar
    renderCardXabarStatus(data.cardXabarStatus || {});

    // Настройки и заявки Paynet + балансы пользователей
    renderAdminPaynetSection(settings, data.pendingTopups || [], data.usersWithBalance || []);

    // Ожидающие заказы
    if (pendingContainer) {
      if (!pendingOrders || pendingOrders.length === 0) {
        pendingContainer.innerHTML = `
          <div class="empty-state-box">
            <div class="empty-state-title">Нет ожидающих заказов</div>
            <div class="empty-state-sub">Все новые заказы будут появляться здесь и в группе</div>
          </div>
        `;
      } else {
        pendingContainer.innerHTML = pendingOrders.map(o => {
          const itemDesc = formatUiItemDesc(o.type, o.amount, false);
          const safeRec = escapeHtmlSafe(o.recipient_username);
          const safeBuyer = escapeHtmlSafe(o.buyer_username);
          const safeComment = escapeHtmlSafe(o.sender_comment);
          const isPaidProc = o.status === 'paid_processing';
          const retryLabel = '🔄 Повторить Fragment';

          const actionsHtml = isPaidProc
            ? `
              <button class="action-btn-confirm" onclick="promptAdminOrder('${o.id}', 'retry', '${safeRec}', '${itemDesc}')">
                ${retryLabel}
              </button>
              <button class="action-btn-confirm" style="background:var(--ok); color:#052e16;" onclick="promptAdminOrder('${o.id}', 'manual_done', '${safeRec}', '${itemDesc}')">
                ✅ Выдал вручную
              </button>
            `
            : `
              <button class="action-btn-confirm" onclick="promptAdminOrder('${o.id}', 'confirm', '${safeRec}', '${itemDesc}')">
                Подтвердить
              </button>
              <button class="action-btn-reject" onclick="promptAdminOrder('${o.id}', 'reject', '${safeRec}', '${itemDesc}')">
                Отклонить
              </button>
            `;

          return `
            <div class="admin-order-card" id="admin-order-${o.id}">
              <div class="order-top">
                <span class="order-code">#${o.id}</span>
                ${Helpers.statusBadge(o.status)}
              </div>
              <div class="order-data-grid">
                <div>
                  <span class="order-field-label">Товар</span>
                  <div class="order-field-val">${itemDesc}</div>
                </div>
                <div>
                  <span class="order-field-label">Сумма</span>
                  <div class="order-field-val">${Helpers.formatUzs(o.price_uzs)}</div>
                </div>
                <div>
                  <span class="order-field-label">Получатель</span>
                  <div class="order-field-val text-accent">${safeRec}</div>
                </div>
                <div>
                  <span class="order-field-label">Покупатель</span>
                  <div class="order-field-val">${safeBuyer}</div>
                </div>
              </div>
              ${safeComment ? `<div class="order-field-label">Чек: <span style="color:#fff">${safeComment}</span></div>` : ''}
              <div class="admin-actions-row" id="actions-row-${o.id}">
                ${actionsHtml}
              </div>
            </div>
          `;
        }).join('');
      }
    }

  } catch (err) {
    Helpers.showToast('Ошибка загрузки данных админки');
    if (pendingContainer) {
      pendingContainer.innerHTML = `
        <div class="empty-state-box">
          <div class="empty-state-title">Доступ ограничен</div>
          <div class="empty-state-sub">Панель доступна только администраторам AbekStars</div>
        </div>
      `;
    }
  }
}

// ===== Управление HUMO Card (@HUMOcardbot) / CardXabar =====

function stopCxQrPolling() {
  if (cxQrPollTimer) {
    clearInterval(cxQrPollTimer);
    cxQrPollTimer = null;
  }
}

function startCxQrPolling() {
  stopCxQrPolling();
  cxQrPollTimer = setInterval(async () => {
    try {
      const cx = await API.getCardXabarStatus();
      renderCardXabarStatus(cx);
      if (cx.connected || cx.authStep === 'connected' || cx.authStep === 'waiting_password' || cx.authStep === 'error') {
        stopCxQrPolling();
        if (cx.connected) {
          Helpers.haptic('success');
          Helpers.showToast('✅ @HUMOcardbot успешно подключён!');
          await loadCatalog();
        }
      }
    } catch (e) {}
  }, 2500);
}

function renderCardXabarStatus(cx) {
  if (!cx) return;
  cachedCxStatus = cx;

  const badge = document.getElementById('cxStatusBadge');
  const autoSelect = document.getElementById('settingAutoConfirmEnabled');
  const connectedBox = document.getElementById('cxConnectedBox');
  const setupBox = document.getElementById('cxSetupBox');
  const accLabel = document.getElementById('cxAccountLabel');
  const botResolved = document.getElementById('cxBotResolvedBadge');
  const apiIdInput = document.getElementById('cxApiId');
  const phoneInput = document.getElementById('cxPhone');
  const codeBox = document.getElementById('cxCodeBox');
  const qrBox = document.getElementById('cxQrBox');
  const qrImg = document.getElementById('cxQrImg');
  const passBox = document.getElementById('cxPasswordBox');
  const passHint = document.getElementById('cxPasswordHint');
  const errBox = document.getElementById('cxErrorBox');
  const logsBox = document.getElementById('cxRecentLogs');

  if (autoSelect) autoSelect.value = cx.autoConfirmEnabled ? 'true' : 'false';
  if (apiIdInput && cx.apiId && !apiIdInput.value) apiIdInput.value = cx.apiId;
  if (phoneInput && cx.phone && !phoneInput.value) phoneInput.value = cx.phone;

  if (badge) {
    if (cx.connected) {
      badge.textContent = '✅ Слушает 24/7';
      badge.className = 'status-badge-clean confirmed';
    } else if (cx.authStep === 'waiting_code' || cx.authStep === 'waiting_qr' || cx.authStep === 'waiting_password') {
      badge.textContent = '⏳ Вход...';
      badge.className = 'status-badge-clean pending';
    } else {
      badge.textContent = 'Не подключён';
      badge.className = 'status-badge-clean pending';
    }
  }

  if (connectedBox) connectedBox.style.display = cx.connected ? 'block' : 'none';
  if (setupBox) setupBox.style.display = cx.connected ? 'none' : 'block';

  if (accLabel) accLabel.textContent = cx.userLabel || 'Telegram активен';
  if (botResolved) {
    const resolvedOk = Boolean(cx.humoResolved || cx.cardXabarResolved);
    botResolved.textContent = cx.humoResolved
      ? '@HUMOcardbot найден'
      : (cx.cardXabarResolved ? 'Бот чеков найден' : 'Ожидаем @HUMOcardbot');
    botResolved.className = resolvedOk ? 'status-badge-clean confirmed' : 'status-badge-clean pending';
  }

  if (codeBox) codeBox.style.display = cx.authStep === 'waiting_code' ? 'block' : 'none';
  if (qrBox) {
    qrBox.style.display = cx.authStep === 'waiting_qr' && cx.qrDataUrl ? 'block' : 'none';
    if (qrImg && cx.qrDataUrl) qrImg.src = cx.qrDataUrl;
  }
  if (passBox) {
    passBox.style.display = cx.authStep === 'waiting_password' ? 'block' : 'none';
    if (passHint) passHint.textContent = cx.passwordHint ? `(подсказка: ${cx.passwordHint})` : '';
  }

  if (errBox) {
    if (cx.lastError) {
      errBox.style.display = 'block';
      errBox.textContent = '⚠️ ' + cx.lastError;
    } else {
      errBox.style.display = 'none';
    }
  }

  if (logsBox) {
    const logs = cx.recentLogs || [];
    if (logs.length === 0) {
      logsBox.innerHTML = '';
    } else {
      logsBox.innerHTML = `<div class="order-field-label" style="margin-bottom:2px;">Последние чеки HUMO Card</div>` +
        logs.map(l => `
          <div class="cx-log-row">
            <span>+${Helpers.formatUzs(l.amount)} (***${l.card_last4 || '----'})</span>
            <span style="color:${l.order_id ? 'var(--ok)' : 'var(--text-soft)'}; font-family:var(--font-mono);">
              ${l.order_id ? '#' + l.order_id : 'Без заказа'}
            </span>
          </div>
        `).join('');
    }
  }
}

async function startCardXabarPhoneAuth() {
  const apiId = document.getElementById('cxApiId')?.value?.trim();
  const apiHash = document.getElementById('cxApiHash')?.value?.trim();
  const phone = document.getElementById('cxPhone')?.value?.trim();
  const btn = document.getElementById('cxSendCodeBtn');

  if (!apiId || !apiHash || !phone) {
    Helpers.haptic('error');
    return Helpers.showToast('Укажите API ID, API Hash и номер телефона');
  }

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span>⏳ Отправка...</span>';
  }

  try {
    const res = await API.cardXabarAuthPhone({ apiId, apiHash, phone });
    Helpers.haptic('success');
    Helpers.showToast(res.message || 'Код отправлен!');
    const st = await API.getCardXabarStatus();
    renderCardXabarStatus(st);
  } catch (err) {
    Helpers.haptic('error');
    Helpers.showToast(err.message || 'Ошибка отправки кода');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<span>📱 Войти по коду</span>';
    }
  }
}

async function submitCardXabarCode() {
  const code = document.getElementById('cxCodeInput')?.value?.trim();
  if (!code) {
    Helpers.haptic('error');
    return Helpers.showToast('Введите код');
  }
  try {
    const res = await API.cardXabarAuthCode(code);
    if (res.needsPassword) {
      Helpers.showToast(res.message || 'Введите облачный пароль 2FA');
    } else {
      Helpers.haptic('success');
      Helpers.showToast('✅ @HUMOcardbot подключён!');
      await loadCatalog();
    }
    const st = await API.getCardXabarStatus();
    renderCardXabarStatus(st);
  } catch (err) {
    Helpers.haptic('error');
    Helpers.showToast(err.message || 'Неверный код');
  }
}

async function startCardXabarQrAuth() {
  const apiId = document.getElementById('cxApiId')?.value?.trim();
  const apiHash = document.getElementById('cxApiHash')?.value?.trim();
  const btn = document.getElementById('cxQrBtn');

  if (!apiId || !apiHash) {
    Helpers.haptic('error');
    return Helpers.showToast('Сначала укажите API ID и API Hash');
  }

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span>⏳ Создание QR...</span>';
  }

  try {
    await API.cardXabarAuthQr({ apiId, apiHash });
    const st = await API.getCardXabarStatus();
    renderCardXabarStatus(st);
    startCxQrPolling();
    Helpers.showToast('Отсканируйте QR в Telegram → Устройства');
  } catch (err) {
    Helpers.haptic('error');
    Helpers.showToast(err.message || 'Ошибка создания QR');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<span>📷 По QR-коду</span>';
    }
  }
}

async function submitCardXabarPassword() {
  const pwd = document.getElementById('cxPasswordInput')?.value;
  if (!pwd) return Helpers.showToast('Введите пароль 2FA');

  try {
    await API.cardXabarAuthPassword(pwd);
    Helpers.haptic('success');
    Helpers.showToast('✅ @HUMOcardbot подключён!');
    stopCxQrPolling();
    const st = await API.getCardXabarStatus();
    renderCardXabarStatus(st);
    await loadCatalog();
  } catch (err) {
    Helpers.haptic('error');
    Helpers.showToast(err.message || 'Ошибка пароля 2FA');
  }
}

async function copyCardXabarSession() {
  try {
    const data = await API.exportCardXabarSession();
    const envBlock = `TG_API_ID=${data.apiId}\nTG_API_HASH=${data.apiHash}\nTG_SESSION=${data.sessionString}`;
    Helpers.copyText(envBlock, 'Переменные для Render скопированы!');
  } catch (err) {
    Helpers.showToast('Ошибка экспорта: ' + err.message);
  }
}

async function disconnectCardXabar() {
  try {
    await API.cardXabarDisconnect();
    Helpers.showToast('Слушатель отключён');
    const st = await API.getCardXabarStatus();
    renderCardXabarStatus(st);
    await loadCatalog();
  } catch (err) {
    Helpers.showToast(err.message || 'Ошибка отключения');
  }
}

// Генерация нового чистого кошелька TON на 24 слова
async function generateWalletInApp() {
  const btn = document.getElementById('genWalletBtn');
  const textarea = document.getElementById('settingFragmentMnemonics');
  const hint = document.getElementById('fragmentWalletAddrHint');
  const copyBtn = document.getElementById('copyTonMnemonicBtn');

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span>⏳ Генерация 24 слов...</span>';
  }

  try {
    const res = await API.generateTonWallet();
    if (res.mnemonics) {
      if (textarea) textarea.value = res.mnemonics;
      if (hint && res.address) {
        hint.textContent = `Стандарт V5R1 (W5) · Новый адрес: ${res.address} (нажмите «Сохранить настройки»!)`;
      }
      if (copyBtn) copyBtn.style.display = 'flex';

      // Копируем в буфер для удобства
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(res.mnemonics).catch(() => {});
      }

      Helpers.haptic('success');
      Helpers.showToast(
        res.address
          ? `✅ Кошелёк ${res.address.slice(0, 6)}...${res.address.slice(-6)} создан! Нажмите «Сохранить настройки»`
          : '✅ Создан валидный кошелёк (24 слова скопированы)'
      );
    }
  } catch (err) {
    Helpers.haptic('error');
    Helpers.showToast('Ошибка создания кошелька: ' + err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '⚡ Сгенерировать 24 слова';
    }
  }
}

function copyTonMnemonicEnv() {
  const words = (document.getElementById('settingFragmentMnemonics')?.value || '').trim().replace(/\s+/g, ' ');
  if (!words || words.split(' ').length < 12) {
    return Helpers.showToast('Сначала сгенерируйте или вставьте 24 слова');
  }
  Helpers.copyText(`TON_MNEMONIC=${words}`, 'TON_MNEMONIC скопирован для Render!');
}

// Запуск авторизации Fragment через API
async function startFragmentAuth() {
  const btn = document.getElementById('startAuthFragmentBtn');
  const phone = document.getElementById('settingFragmentPhone')?.value?.trim();
  const mnemonics = document.getElementById('settingFragmentMnemonics')?.value?.trim();
  const apiKey = document.getElementById('settingFragmentApiKey')?.value?.trim();

  if (!phone) {
    Helpers.haptic('error');
    return Helpers.showToast('Введите номер телефона (+998...)');
  }
  if (!mnemonics) {
    Helpers.haptic('error');
    return Helpers.showToast('Введите seed-фразу (24 слова)');
  }

  const words = mnemonics.split(/\s+/).filter(Boolean);
  if (words.length !== 24) {
    Helpers.haptic('error');
    return Helpers.showToast(`Требуется ровно 24 слова (сейчас: ${words.length}). Tonkeeper: Настройки -> Резервная копия`);
  }

  if (!apiKey) {
    Helpers.haptic('error');
    return Helpers.showToast('Укажите API Ключ! Получите его на fragment-api.com');
  }

  // Если вставлен прямой JWT-токен (начинается на eyJ), активируем его без запроса к Telegram
  if (apiKey.startsWith('eyJ')) {
    try {
      Helpers.showToast('Активация JWT токена Fragment...');
      await API.saveSettings({
        fragmentEnabled: true,
        fragmentPhone: phone,
        fragmentMnemonics: mnemonics,
        fragmentApiKey: apiKey
      });
      Helpers.haptic('success');
      Helpers.showToast('✅ Fragment успешно авторизован!');
      await loadAdminData();
      return;
    } catch (e) {
      Helpers.showToast('Ошибка: ' + e.message);
      return;
    }
  }

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span>⏳ Ожидание нажатия в Telegram...</span>';
  }

  Helpers.showToast('Запрос отправлен. Нажмите «Авторизоваться» в Telegram!');

  try {
    const res = await API.authenticateFragment({
      phone,
      mnemonics,
      apiKey
    });

    Helpers.haptic('success');
    Helpers.showToast('✅ Fragment успешно авторизован!');
    
    // Перезагружаем статус
    loadAdminInfo();
  } catch (err) {
    Helpers.haptic('error');
    Helpers.showToast(err.message || 'Ошибка авторизации Fragment');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<span>🔑 Авторизовать Fragment</span>';
    }
  }
}

async function saveAdminSettings() {
  const btn = document.getElementById('saveSettingsBtn');
  const fBtn = document.getElementById('saveFragmentBtn');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span>Сохранение...</span>';
  }
  if (fBtn) {
    fBtn.disabled = true;
    fBtn.innerHTML = '<span>Сохранение...</span>';
  }

  const starPriceUzs = document.getElementById('settingStarPrice')?.value;
  const premium3Uzs = document.getElementById('settingPrem3')?.value;
  const premium6Uzs = document.getElementById('settingPrem6')?.value;
  const premium12Uzs = document.getElementById('settingPrem12')?.value;
  const cardNumber = document.getElementById('settingCardNumber')?.value;
  const ordersChatId = document.getElementById('settingOrdersGroup')?.value;

  const fragmentEnabled = document.getElementById('settingFragmentEnabled')?.value === 'true';
  const fragmentPhone = document.getElementById('settingFragmentPhone')?.value;
  const fragmentMnemonics = document.getElementById('settingFragmentMnemonics')?.value;
  const fragmentApiKey = document.getElementById('settingFragmentApiKey')?.value;
  const autoConfirmEnabled = document.getElementById('settingAutoConfirmEnabled')?.value === 'true';
  const lowTonThreshold = document.getElementById('settingLowTonThreshold')?.value;
  const costStarUzs = document.getElementById('settingCostStar')?.value;
  const costPrem3Uzs = document.getElementById('settingCostPrem3')?.value;
  const costPrem6Uzs = document.getElementById('settingCostPrem6')?.value;
  const costPrem12Uzs = document.getElementById('settingCostPrem12')?.value;
  const paynetEnabled = document.getElementById('settingPaynetEnabled')?.value === 'true';
  const paynetFeePct = document.getElementById('settingPaynetFeePct')?.value;
  const paynetTtlMinutes = document.getElementById('settingPaynetTtlMinutes')?.value;
  const paynetMinCashUzs = document.getElementById('settingPaynetMinCashUzs')?.value;
  const paynetTarget = document.getElementById('settingPaynetTarget')?.value;
  const paynetCards = document.getElementById('settingPaynetCards')?.value;

  try {
    const res = await API.updateAdminSettings({
      starPriceUzs,
      premium3Uzs,
      premium6Uzs,
      premium12Uzs,
      cardNumber,
      ordersChatId,
      fragmentEnabled,
      fragmentPhone,
      fragmentMnemonics,
      fragmentApiKey,
      autoConfirmEnabled,
      lowTonThreshold,
      costStarUzs,
      costPrem3Uzs,
      costPrem6Uzs,
      costPrem12Uzs,
      paynetEnabled,
      paynetFeePct,
      paynetTtlMinutes,
      paynetMinCashUzs,
      paynetTarget,
      paynetCards
    });

    Helpers.haptic('success');
    Helpers.showToast('Настройки успешно сохранены');

    // Обновляем локальный каталог и пересчитываем прибыль в админке
    await loadCatalog();
    loadAdminInfo();
  } catch (err) {
    Helpers.haptic('error');
    Helpers.showToast(err.message || 'Ошибка сохранения');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<span>Сохранить тарифы</span>';
    }
    if (fBtn) {
      fBtn.disabled = false;
      fBtn.innerHTML = '<span>Сохранить настройки Fragment</span>';
    }
  }
}

function renderAdminPaynetSection(settings = {}, topups = [], usersWithBalance = []) {
  const badge = document.getElementById('paynetAdminStatusBadge');
  const pEnabled = document.getElementById('settingPaynetEnabled');
  const pFee = document.getElementById('settingPaynetFeePct');
  const pTtl = document.getElementById('settingPaynetTtlMinutes');
  const pMin = document.getElementById('settingPaynetMinCashUzs');
  const pTarget = document.getElementById('settingPaynetTarget');
  const pCards = document.getElementById('settingPaynetCards');

  const enabled = settings.paynet_enabled !== 'false';
  if (pEnabled) pEnabled.value = enabled ? 'true' : 'false';
  if (pFee) pFee.value = settings.paynet_fee_pct ?? 3;
  if (pTtl) pTtl.value = settings.paynet_ttl_minutes ?? 10;
  if (pMin) pMin.value = settings.paynet_min_cash_uzs ?? 5000;
  if (pTarget) pTarget.value = settings.paynet_target ?? '';
  if (pCards) pCards.value = settings.paynet_cards ?? '';

  if (badge) {
    badge.textContent = enabled ? 'Вкл' : 'Выкл';
    badge.className = `status-badge-clean ${enabled ? 'confirmed' : 'rejected'}`;
  }

  const topupsList = document.getElementById('adminTopupsList');
  if (topupsList) {
    if (!topups || topups.length === 0) {
      topupsList.innerHTML = `<div class="field-help">Заявок на пополнение через Paynet пока нет</div>`;
    } else {
      topupsList.innerHTML = topups.slice(0, 10).map(t => {
        const canAct = t.status === 'pending' || t.status === 'awaiting_payment' || t.status === 'expired';
        const stLabel = t.status === 'confirmed'
          ? '<span class="status-badge-clean confirmed">Зачислено</span>'
          : t.status === 'pending'
            ? '<span class="status-badge-clean processing">На проверке</span>'
            : t.status === 'awaiting_payment'
              ? '<span class="status-badge-clean pending">Таймер</span>'
              : `<span class="status-badge-clean rejected">${escapeHtmlSafe(t.status)}</span>`;

        return `
          <div class="admin-order-card" style="padding:10px 12px;">
            <div class="order-top" style="margin-bottom:6px;">
              <span class="order-code">#${escapeHtmlSafe(t.id)} · ${escapeHtmlSafe(t.buyer_username || t.telegram_id)}</span>
              ${stLabel}
            </div>
            <div style="font-size:0.75rem; color:var(--text-mute); margin-bottom:${canAct ? '8px' : '0'};">
              Внесено: <strong style="color:#fff">${Helpers.formatUzs(t.cash_amount_uzs)}</strong> → к зачислению: <strong style="color:var(--ok)">${Helpers.formatUzs(t.expected_card_uzs)}</strong>
            </div>
            ${canAct ? `
              <div class="admin-actions-row">
                <button class="action-btn-confirm" onclick="handleAdminTopup('${t.id}', 'confirm')">✅ Зачислить</button>
                <button class="action-btn-reject" onclick="handleAdminTopup('${t.id}', 'reject')">Отклонить</button>
              </div>
            ` : ''}
          </div>
        `;
      }).join('');
    }
  }

  const balList = document.getElementById('adminUsersBalanceList');
  if (balList) {
    if (!usersWithBalance || usersWithBalance.length === 0) {
      balList.innerHTML = `<div class="field-help">Пользователей с положительным балансом пока нет</div>`;
    } else {
      balList.innerHTML = usersWithBalance.slice(0, 15).map(u => `
        <div class="cx-log-row">
          <span>${u.username ? '@' + escapeHtmlSafe(u.username) : escapeHtmlSafe(u.first_name || 'ID')} <span style="opacity:0.6;">(${u.telegram_id})</span></span>
          <strong style="color:var(--ok);">${Helpers.formatUzs(u.balance_uzs)}</strong>
        </div>
      `).join('');
    }
  }
}

async function handleAdminTopup(topupId, action) {
  try {
    await API.adminTopupAction(topupId, action);
    Helpers.haptic('success');
    Helpers.showToast(action === 'confirm' ? 'Баланс пользователя пополнен!' : 'Заявка отклонена');
    await refreshActiveBannerFromServer();
    loadAdminInfo();
  } catch (err) {
    Helpers.haptic('error');
    Helpers.showToast(err.message || 'Ошибка обработки заявки');
  }
}

async function submitAdminUserBalance() {
  const idInput = document.getElementById('adminBalIdentifier');
  const deltaInput = document.getElementById('adminBalDelta');
  const noteInput = document.getElementById('adminBalNote');
  const btn = document.getElementById('adminAdjustBalBtn');

  const identifier = idInput?.value?.trim();
  const deltaUzs = Number(deltaInput?.value || 0);
  const note = noteInput?.value?.trim() || '';

  if (!identifier) return Helpers.showToast('Укажите @username или Telegram ID');
  if (!Number.isFinite(deltaUzs) || deltaUzs === 0) return Helpers.showToast('Укажите ненулевую сумму (+ или -)');

  if (btn) { btn.disabled = true; btn.innerHTML = '<span>Обновление...</span>'; }
  try {
    const res = await API.adminAdjustUserBalance(identifier, deltaUzs, note);
    Helpers.haptic('success');
    Helpers.showToast(`Готово! Новый баланс: ${Helpers.formatUzs(res.newBalanceUzs)}`);
    if (deltaInput) deltaInput.value = '';
    if (noteInput) noteInput.value = '';
    await refreshActiveBannerFromServer();
    loadAdminInfo();
  } catch (err) {
    Helpers.haptic('error');
    Helpers.showToast(err.message || 'Не удалось обновить баланс');
  } finally {
    if (btn) { btn.disabled = false; btn.innerHTML = '<span>Обновить баланс пользователя</span>'; }
  }
}

// Защита от мисклика в Mini App
function promptAdminOrder(orderId, action, recipient, itemDesc) {
  Helpers.haptic('warning');

  const isReject = action === 'reject';
  const msg = action === 'retry'
    ? `Повторить автовыдачу заказа #${orderId} (${itemDesc} на ${recipient}) через Fragment?`
    : action === 'manual_done'
      ? `Отметить заказ #${orderId} как уже выданный вручную? Клиенту уйдёт уведомление об успехе.`
      : action === 'confirm'
        ? `Вы уверены? Подтвердить заказ #${orderId} и отправить ${itemDesc} на ${recipient}?`
        : `Вы уверены, что хотите отклонить заказ #${orderId}?`;

  if (tg && typeof tg.showConfirm === 'function') {
    tg.showConfirm(msg, (confirmed) => {
      if (confirmed) {
        handleAdminOrder(orderId, action);
      }
    });
  } else {
    const row = document.getElementById(`actions-row-${orderId}`);
    if (row) {
      const btnText = action === 'retry'
        ? '🔄 Да, повторить Fragment'
        : action === 'manual_done'
          ? '✅ Да, выдано вручную'
          : action === 'confirm'
            ? '⚡ Да, точно выдать'
            : '❌ Да, точно отклонить';
      row.innerHTML = `
        <button class="${isReject ? 'action-btn-reject' : 'action-btn-confirm'}" style="font-weight:700;" onclick="handleAdminOrder('${orderId}', '${action}')">
          ${btnText}
        </button>
        <button class="action-btn-reject" style="background:#1e293b; color:#94a3b8;" onclick="loadAdminInfo()">
          Отмена
        </button>
      `;
    }
  }
}

async function handleAdminOrder(orderId, action) {
  Helpers.haptic('medium');

  try {
    const res = await API.adminOrderAction(orderId, action);
    Helpers.haptic('success');

    if ((action === 'confirm' || action === 'retry') && res.fragment) {
      if (res.fragment.success) {
        Helpers.showToast(`✅ Выдано через Fragment!`);
      } else {
        Helpers.showToast(`⏳ Оплата есть, но Fragment: ${res.fragment.error}`);
      }
    } else if (action === 'manual_done') {
      Helpers.showToast('✅ Заказ отмечен как выполненный');
    } else {
      Helpers.showToast(action === 'reject' ? 'Заказ отклонён' : 'Готово');
    }

    loadAdminInfo();
    refreshActiveBannerFromServer();
  } catch (err) {
    Helpers.haptic('error');
    Helpers.showToast(err.message || 'Ошибка выполнения действия');
  }
}

// ===== Баланс TON, статистика прибыли и рассылка (Admin) =====

function renderAdminTonBalance(wallet, threshold) {
  const valEl = document.getElementById('adminTonBalanceVal');
  const badgeEl = document.getElementById('adminTonStatusBadge');
  const hintEl = document.getElementById('adminTonAddressHint');
  const thr = Number(threshold || cachedLowTonThreshold || 5);

  if (hintEl) {
    const addr = wallet?.address ? ` · ${wallet.address.slice(0, 8)}...${wallet.address.slice(-6)}` : '';
    hintEl.textContent = `Порог уведомления: ${thr} TON${addr}`;
  }
  if (!valEl || !badgeEl) return;

  if (!wallet || !wallet.success) {
    valEl.textContent = '— TON';
    badgeEl.textContent = wallet?.error ? 'Ошибка сети' : 'Неизвестно';
    badgeEl.className = 'status-badge-clean pending';
    return;
  }

  valEl.textContent = wallet.balanceFormatted || `${Number(wallet.balance || 0).toFixed(3)} TON`;
  if (wallet.balance < 1) {
    badgeEl.textContent = 'Критично (< 1 TON)';
    badgeEl.className = 'status-badge-clean rejected';
  } else if (wallet.balance < thr) {
    badgeEl.textContent = `Низкий (< ${thr} TON)`;
    badgeEl.className = 'status-badge-clean pending';
  } else {
    badgeEl.textContent = 'В норме';
    badgeEl.className = 'status-badge-clean confirmed';
  }
}

async function refreshAdminTonBalance() {
  Helpers.haptic('light');
  try {
    const res = await API.getAdminTonBalance();
    renderAdminTonBalance(res, res.threshold);
    Helpers.showToast('Баланс TON обновлён');
  } catch (err) {
    Helpers.showToast(err.message || 'Не удалось обновить баланс TON');
  }
}

function switchProfitPeriod(period) {
  Helpers.haptic('light');
  selectedProfitPeriod = period;
  document.querySelectorAll('.period-pill').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.period === period);
  });
  renderProfitStats();
}

function renderProfitStats() {
  const stats = cachedProfitStats?.[selectedProfitPeriod];
  if (!stats) return;

  const netEl = document.getElementById('profitNetVal');
  const revEl = document.getElementById('profitRevVal');
  const costEl = document.getElementById('profitCostVal');
  const salesEl = document.getElementById('profitSalesVal');
  const marginEl = document.getElementById('profitMarginBadge');
  const hintEl = document.getElementById('profitDetailHint');

  if (netEl) {
    const sign = stats.profitUzs > 0 ? '+' : '';
    netEl.textContent = `${sign}${Helpers.formatUzs(stats.profitUzs)}`;
    netEl.className = `profit-val ${stats.profitUzs >= 0 ? 'profit-ok' : 'profit-neg'}`;
  }
  if (revEl) revEl.textContent = Helpers.formatUzs(stats.revenueUzs);
  if (costEl) costEl.textContent = Helpers.formatUzs(stats.costUzs);
  if (salesEl) {
    salesEl.textContent = `${stats.orders} зак. (${stats.starsCount.toLocaleString('ru-RU')} ★ · Prem: ${stats.premiumCount})`;
  }
  if (marginEl) {
    marginEl.textContent = `Маржа ${stats.marginPct}%`;
    marginEl.className = `status-badge-clean ${stats.profitUzs >= 0 ? 'confirmed' : 'rejected'}`;
  }
  if (hintEl) {
    const tonNote = stats.tonSpent > 0 ? ` · Потрачено TON: ${stats.tonSpent}` : '';
    hintEl.textContent = `Оплачено: ${stats.confirmedOrders} выполн. / ${stats.processingOrders} в обработке${tonNote}`;
  }
}

function renderBroadcastAudience(bStats) {
  const badge = document.getElementById('broadcastAudienceBadge');
  if (!badge || !bStats) return;
  badge.textContent = `В базе: ${bStats.active} акт. / ${bStats.total}`;
}

async function sendBroadcastTest() {
  const textEl = document.getElementById('broadcastTextInput');
  const includeBtnEl = document.getElementById('broadcastIncludeBtn');
  const btn = document.getElementById('broadcastTestBtn');
  const text = (textEl?.value || '').trim();
  if (!text) {
    Helpers.haptic('error');
    Helpers.showToast('Введите текст сообщения');
    return;
  }

  Helpers.haptic('light');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span>Отправка...</span>'; }
  try {
    await API.sendBroadcastTest(text, Boolean(includeBtnEl?.checked));
    Helpers.haptic('success');
    Helpers.showToast('Тестовое сообщение отправлено вам в чат бота');
  } catch (err) {
    Helpers.haptic('error');
    Helpers.showToast(err.message || 'Ошибка отправки теста');
  } finally {
    if (btn) { btn.disabled = false; btn.innerHTML = '<span>Тест мне</span>'; }
  }
}

function restoreBroadcastButtons() {
  const row = document.getElementById('broadcastActionRow');
  if (!row) return;
  row.innerHTML = `
    <button type="button" class="cta-secondary-btn" style="flex:1; padding:11px; font-size:0.78rem;" id="broadcastTestBtn" onclick="sendBroadcastTest()">
      <span>Тест мне</span>
    </button>
    <button type="button" class="cta-primary-btn" style="flex:1.4; padding:11px; font-size:0.78rem;" id="broadcastSendBtn" onclick="promptAdminBroadcast()">
      <span>Отправить всем</span>
    </button>
  `;
}

function promptAdminBroadcast() {
  const textEl = document.getElementById('broadcastTextInput');
  const text = (textEl?.value || '').trim();
  if (!text) {
    Helpers.haptic('error');
    Helpers.showToast('Введите текст для рассылки');
    return;
  }

  Helpers.haptic('warning');
  const msg = 'Отправить это сообщение всем пользователям бота? Действие нельзя отменить.';
  if (tg && typeof tg.showConfirm === 'function') {
    tg.showConfirm(msg, (confirmed) => {
      if (confirmed) executeAdminBroadcast();
    });
  } else {
    const row = document.getElementById('broadcastActionRow');
    if (row) {
      row.innerHTML = `
        <button type="button" class="action-btn-confirm" style="font-weight:700;" onclick="executeAdminBroadcast()">
          📣 Да, разослать всем
        </button>
        <button type="button" class="action-btn-reject" style="background:var(--surface-card-elevated); color:var(--text-mute);" onclick="restoreBroadcastButtons()">
          Отмена
        </button>
      `;
    }
  }
}

async function executeAdminBroadcast() {
  const textEl = document.getElementById('broadcastTextInput');
  const includeBtnEl = document.getElementById('broadcastIncludeBtn');
  const resBox = document.getElementById('broadcastResultBox');
  const row = document.getElementById('broadcastActionRow');
  const text = (textEl?.value || '').trim();
  if (!text) return restoreBroadcastButtons();

  if (row) {
    row.querySelectorAll('button').forEach(b => { b.disabled = true; });
  }
  if (resBox) {
    resBox.style.display = 'block';
    resBox.textContent = '⏳ Идёт рассылка по базе пользователей...';
  }

  try {
    const res = await API.sendBroadcast(text, Boolean(includeBtnEl?.checked));
    Helpers.haptic('success');
    Helpers.showToast(`Рассылка завершена: доставлено ${res.sent} из ${res.total}`);
    if (res.broadcastStats) renderBroadcastAudience(res.broadcastStats);
    if (resBox) {
      resBox.style.display = 'block';
      resBox.style.color = 'var(--ok)';
      resBox.textContent = `✅ Доставлено: ${res.sent} из ${res.total} (заблок.: ${res.blocked}, ошибок: ${res.failed})`;
    }
  } catch (err) {
    Helpers.haptic('error');
    Helpers.showToast(err.message || 'Ошибка рассылки');
    if (resBox) {
      resBox.style.display = 'block';
      resBox.style.color = 'var(--error)';
      resBox.textContent = `❌ ${err.message || 'Ошибка рассылки'}`;
    }
  } finally {
    restoreBroadcastButtons();
  }
}
