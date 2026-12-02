const dns = require('dns');
if (typeof dns.setDefaultResultOrder === 'function') {
  dns.setDefaultResultOrder('ipv4first');
}
require('dotenv').config();
const https = require('https');
const express = require('express');
const cors = require('cors');
const { Telegraf } = require('telegraf');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { initDatabase, dao, calculateCostUzs } = require('./database');
const { authMiddleware } = require('./auth');
const { FragmentService } = require('./fragment');
const { CardXabarService } = require('./cardxabar');

// ===== Конфигурация =====
const BOT_TOKEN = process.env.BOT_TOKEN;
let WEBAPP_URL = process.env.RENDER_EXTERNAL_URL || process.env.WEBAPP_URL || '';
const PORT = process.env.PORT || 3001;

if (!BOT_TOKEN) {
  console.error('❌ BOT_TOKEN не задан!');
  process.exit(1);
}

// Принудительно IPv4 для запросов Telegraf (защита от ETIMEDOUT на облачных хостингах с IPv6 DNS)
const telegramAgent = new https.Agent({ keepAlive: true, family: 4 });
const bot = new Telegraf(BOT_TOKEN, { telegram: { agent: telegramAgent } });
const app = express();

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'frontend')));

const auth = authMiddleware(BOT_TOKEN);
const adminStates = new Map();

// Экранирование HTML для безопасной отправки в Telegram
function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getAdminIds() {
  const fallback = (process.env.ADMIN_IDS || '6533711641,5379376281').trim();
  const str = dao.getSetting('admin_ids') || fallback;
  return str.split(',').map(s => s.trim()).filter(Boolean).map(Number);
}

function isAdmin(telegramId) {
  const admins = getAdminIds();
  return admins.includes(Number(telegramId));
}

function addAdmin(telegramId) {
  const admins = getAdminIds();
  if (!admins.includes(Number(telegramId))) {
    admins.push(Number(telegramId));
    dao.setSetting('admin_ids', admins.join(','));
  }
}

function formatUzs(num) {
  return Number(num).toLocaleString('ru-RU') + ' сум';
}

// Middleware для защиты админ-роутов API
function requireAdmin(req, res, next) {
  if (!req.telegramUser || !isAdmin(req.telegramUser.id)) {
    return res.status(403).json({ error: 'Доступ разрешён только администратору' });
  }
  next();
}

// ===== Вспомогательные функции заказов и автовыдачи =====

function formatOrderItemDesc(type, amount) {
  if (type === 'stars') return `${amount} Telegram Stars`;
  return `Telegram Premium на ${amount} мес.`;
}

function calculateBasePrice(type, amount, settings) {
  if (type === 'stars') {
    const starsCount = Number(amount);
    const minStars = Number(settings.min_stars || 50);
    if (isNaN(starsCount) || starsCount < minStars) {
      throw new Error(`Минимум ${minStars} звёзд`);
    }
    const starPrice = Number(settings.star_price_uzs || 210);
    return {
      basePriceUzs: starsCount * starPrice,
      normalizedAmount: starsCount,
      itemDescription: formatOrderItemDesc('stars', starsCount)
    };
  }
  if (type === 'premium') {
    const months = Number(amount);
    let price = 0;
    if (months === 3) price = Number(settings.premium_3_uzs || 163000);
    else if (months === 6) price = Number(settings.premium_6_uzs || 220000);
    else if (months === 12) price = Number(settings.premium_12_uzs || 390000);
    else throw new Error('Некорректный срок Premium');
    return {
      basePriceUzs: price,
      normalizedAmount: months,
      itemDescription: formatOrderItemDesc('premium', months)
    };
  }
  throw new Error('Покупка TON отключена в данном магазине');
}

function validateAndFormatRecipient(type, recipientUsername) {
  if (type !== 'stars' && type !== 'premium') {
    throw new Error('Покупка TON отключена в данном магазине');
  }
  if (!recipientUsername) {
    throw new Error('Укажите @username получателя');
  }
  const cleanUsername = String(recipientUsername).replace(/^@/, '').trim();
  if (!cleanUsername) {
    throw new Error('Некорректный username');
  }
  return {
    fullRecipient: '@' + cleanUsername,
    cleanMemo: ''
  };
}

async function sendToAdminAndGroup(htmlMessage, extraOptions = {}) {
  const ordersChatId = dao.getSetting('orders_chat_id');
  if (ordersChatId) {
    try {
      await bot.telegram.sendMessage(ordersChatId, htmlMessage, {
        parse_mode: 'HTML',
        ...extraOptions
      });
    } catch (err) {
      console.warn('Ошибка отправки в группу заказов:', err.message);
    }
  }

  const admins = getAdminIds();
  for (const adminId of admins) {
    if (String(adminId) === String(ordersChatId)) continue;
    try {
      await bot.telegram.sendMessage(adminId, htmlMessage, {
        parse_mode: 'HTML',
        ...extraOptions
      });
    } catch (err) {
      console.warn(`Не удалось отправить админу ${adminId}:`, err.message);
    }
  }
}

async function notifyAdminsOfPendingOrder(order) {
  const itemDesc = formatOrderItemDesc(order.type, order.amount);
  const cardDue = Number(order.card_pay_uzs || 0) > 0 ? Number(order.card_pay_uzs) : Number(order.price_uzs);
  const balLine = Number(order.balance_used_uzs || 0) > 0
    ? `• <b>С баланса (при выдаче):</b> <code>${formatUzs(order.balance_used_uzs)}</code> | <b>На карту:</b> <code>${formatUzs(cardDue)}</code>\n`
    : '';

  const adminMessage =
    `<b>НОВЫЙ ЗАКАЗ #${escapeHtml(order.id)}</b>\n\n` +
    `• <b>Покупатель:</b> ${escapeHtml(order.buyer_username)} (ID: <code>${order.telegram_id}</code>)\n` +
    `• <b>Получатель:</b> <code>${escapeHtml(order.recipient_username)}</code>\n` +
    `• <b>Товар:</b> ${escapeHtml(itemDesc)}\n` +
    `• <b>Общая сумма:</b> <code>${formatUzs(order.price_uzs)}</code>\n` +
    balLine +
    `• <b>Карта оплаты:</b> <code>${escapeHtml(order.card_number)}</code>\n` +
    (order.sender_comment ? `• <b>Чек / отправитель:</b> ${escapeHtml(order.sender_comment)}\n` : '') +
    `\n<i>Статус: ожидает проверки платежа</i>`;

  await sendToAdminAndGroup(adminMessage, {
    reply_markup: {
      inline_keyboard: [
        [
          { text: '✅ Подтвердить', callback_data: `pre_confirm_${order.id}` },
          { text: '❌ Отклонить', callback_data: `pre_reject_${order.id}` }
        ]
      ]
    }
  });
}

async function sendDeliveredClientMessage(order) {
  const itemDesc = formatOrderItemDesc(order.type, order.amount);
  const clientMsg =
    `<b>Заказ #${escapeHtml(order.id)} выполнен</b>\n\n` +
    `Товар: <b>${escapeHtml(itemDesc)}</b>\n` +
    `Получатель: <code>${escapeHtml(order.recipient_username)}</code>\n` +
    `Сумма: <b>${formatUzs(order.price_uzs)}</b>\n\n` +
    `Товар успешно доставлен. Спасибо за покупку в AbekStars.`;

  try {
    await bot.telegram.sendMessage(order.telegram_id, clientMsg, {
      parse_mode: 'HTML',
      disable_web_page_preview: true
    });
  } catch (e) {
    console.warn('Не удалось уведомить клиента:', e.message);
  }
}

/**
 * Единая точка выполнения заказа (отправка Stars / Premium через Fragment).
 */
async function fulfillOrder(orderId, { confirmedBy = 'Admin', source = 'manual', cardXabarInfo = null, skipGroupNotice = false, balanceAlreadyDebited = false } = {}) {
  const order = dao.getOrder(orderId);
  if (!order) return { ok: false, reason: 'not_found' };
  if (order.status === 'confirmed') return { ok: false, reason: 'already_confirmed', order };

  // Если заказ с частичной оплатой балансом подтверждается приходом по карте/админом, списываем остаток баланса безопасно до выдачи
  const plannedBalanceUsed = Number(order.balance_used_uzs || 0);
  if (plannedBalanceUsed > 0 && !balanceAlreadyDebited && order.status !== 'paid_processing' && source !== 'balance' && source !== 'retry') {
    const deb = dao.debitUserBalanceIfEnough(order.telegram_id, plannedBalanceUsed, 'order_partial', order.id);
    if (!deb.ok) {
      await sendToAdminAndGroup(
        `⚠️ <b>Заказ #${escapeHtml(order.id)} — не хватило баланса для частичной оплаты!</b>\n` +
        `Клиент ${escapeHtml(order.buyer_username)} (ID: <code>${order.telegram_id}</code>) ожидал списания <code>${formatUzs(plannedBalanceUsed)}</code> с баланса, но на счёте только <code>${formatUzs(deb.balance)}</code>. Автовыдача остановлена.`
      ).catch(() => {});
      return { ok: false, reason: 'insufficient_partial_balance', balance: deb.balance };
    }
  }

  // Сразу фиксируем статус 'paid_processing' (оплата получена), чтобы исключить гонку и потерю заказа
  dao.updateOrderStatus(orderId, 'paid_processing', source);

  const deliveryRes = await FragmentService.dispatchOrder(order);
  console.log(`⚡ [Order Fulfill #${orderId} via ${source}]`, deliveryRes);

  const itemDesc = formatOrderItemDesc(order.type, order.amount);

  if (deliveryRes.success) {
    const curSettings = dao.getAllSettings();
    const orderCostUzs = Number(order.cost_uzs || 0) > 0
      ? Number(order.cost_uzs)
      : calculateCostUzs(order.type, order.amount, curSettings);
    dao.updateOrderDeliveryCost(orderId, {
      costUzs: orderCostUzs,
      tonSpent: deliveryRes.tonSpent || 0,
      txHash: deliveryRes.txHash || ''
    });
    dao.updateOrderStatus(orderId, 'confirmed', source);
    await sendDeliveredClientMessage(dao.getOrder(orderId));
  } else {
    const waitClientMsg =
      `✅ <b>Оплата по заказу #${escapeHtml(order.id)} получена!</b>\n\n` +
      `Товар: <b>${escapeHtml(itemDesc)}</b>\n` +
      `Получатель: <code>${escapeHtml(order.recipient_username)}</code>\n` +
      `Сумма: <b>${formatUzs(order.price_uzs)}</b>\n\n` +
      `⏳ Администратор уже получил заказ и скоро отправит его вручную — не переживайте, статус заказа виден в шапке магазина.`;
    try {
      await bot.telegram.sendMessage(order.telegram_id, waitClientMsg, { parse_mode: 'HTML' });
    } catch (e) {
      console.warn('Не удалось уведомить клиента:', e.message);
    }
  }

  // После попытки автовыдачи проверяем остаток TON (при падении ниже порога уведомим админа)
  checkLowTonBalanceAndNotify({ triggerOrderId: orderId }).catch(() => {});

  if (!skipGroupNotice) {
    let deliveryNote = '';
    if (deliveryRes.success) {
      deliveryNote = `⚡ <b>Fragment:</b> ${escapeHtml(deliveryRes.message)}`;
      if (deliveryRes.txHash) {
        deliveryNote += `\n🔗 <code>${escapeHtml(deliveryRes.txHash)}</code>`;
      }
    } else {
      deliveryNote = `⚠️ <b>Fragment:</b> ${escapeHtml(deliveryRes.error)}\n<i>Заказ помечен «Оплачен · Ожидает выдачи». Пополните TON и нажмите «🔄 Повторить Fragment» или выдайте вручную.</i>`;
    }

    const header = source === 'cardxabar'
      ? `⚡ <b>АВТООПЛАТА CARDXABAR (#${escapeHtml(order.id)})</b>`
      : source === 'balance'
        ? `💼 <b>ОПЛАТА С БАЛАНСА (#${escapeHtml(order.id)})</b>`
        : source === 'retry'
          ? `🔄 <b>ПОВТОРНАЯ ВЫДАЧА (#${escapeHtml(order.id)})</b> (${escapeHtml(confirmedBy)})`
          : `✅ <b>ЗАКАЗ #${escapeHtml(order.id)} ПОДТВЕРЖДЁН</b> (${escapeHtml(confirmedBy)})`;

    const cardLine = cardXabarInfo
      ? `💳 Зачислено: <code>+${formatUzs(cardXabarInfo.amount)}</code> (карта ***${escapeHtml(cardXabarInfo.cardLast4)})\n`
      : '';

    const balUsedLine = Number(order.balance_used_uzs || 0) > 0
      ? `• <b>Списано с баланса:</b> <code>${formatUzs(order.balance_used_uzs)}</code>\n`
      : '';

    const groupMsg =
      `${header}\n\n` +
      cardLine +
      balUsedLine +
      `• <b>Покупатель:</b> ${escapeHtml(order.buyer_username)}\n` +
      `• <b>Получатель:</b> <code>${escapeHtml(order.recipient_username)}</code>\n` +
      `• <b>Товар:</b> ${escapeHtml(itemDesc)}\n` +
      `• <b>Сумма:</b> <code>${formatUzs(order.price_uzs)}</code>\n\n` +
      deliveryNote;

    const extraOpts = deliveryRes.success
      ? {}
      : {
          reply_markup: {
            inline_keyboard: [
              [
                { text: '🔄 Повторить Fragment', callback_data: `retry_frag_${order.id}` },
                { text: '✅ Выдано вручную', callback_data: `manual_done_${order.id}` }
              ]
            ]
          }
        };

    await sendToAdminAndGroup(groupMsg, extraOpts);
  }

  return { ok: true, order: dao.getOrder(orderId), fragment: deliveryRes };
}

async function completeOrderManually(orderId) {
  const order = dao.getOrder(orderId);
  if (!order) return { ok: false, reason: 'not_found' };
  if (order.status === 'confirmed') return { ok: false, reason: 'already_confirmed', order };
  if (Number(order.cost_uzs || 0) <= 0) {
    const estCost = calculateCostUzs(order.type, order.amount, dao.getAllSettings());
    dao.updateOrderDeliveryCost(orderId, { costUzs: estCost, tonSpent: 0 });
  }
  dao.updateOrderStatus(orderId, 'confirmed', 'manual');
  await sendDeliveredClientMessage(order);
  return { ok: true, order: dao.getOrder(orderId) };
}

// ===== Предпросмотр получателя, мониторинг TON, статистика и рассылка =====

const recipientPreviewCache = new Map();
const RECIPIENT_CACHE_TTL_MS = 5 * 60 * 1000;
let lowTonCheckInFlight = false;
let broadcastInProgress = false;

function decodeHtmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .trim();
}

async function fetchWebAvatarOrPreview(clean, timeoutMs = 4500) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`https://t.me/${encodeURIComponent(clean)}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9'
      },
      signal: controller.signal
    });
    if (!res.ok) return null;
    const html = await res.text();
    if (!html || (!html.includes('tgme_page') && !html.includes('og:title'))) {
      return null;
    }

    const meta = (prop) => {
      const m = html.match(new RegExp(`<meta\\s+property=["']${prop}["']\\s+content=["']([^"']*)["']`, 'i'));
      return m ? decodeHtmlEntities(m[1]) : '';
    };
    const extraMatch = html.match(/class="tgme_page_extra"[^>]*>([\s\S]*?)<\/div>/i);
    const extra = extraMatch ? decodeHtmlEntities(extraMatch[1].replace(/<[^>]+>/g, '')) : '';
    const titleMatch = html.match(/class="tgme_page_title"[^>]*>([\s\S]*?)<\/div>/i);
    const pageTitle = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '')) : '';
    const actionMatch = html.match(/class="tgme_action_button_new[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
    const actionBtn = actionMatch ? decodeHtmlEntities(actionMatch[1].replace(/<[^>]+>/g, '')) : '';

    const ogTitle = meta('og:title');
    const ogImage = meta('og:image');
    const hasPhoto = /tgme_page_photo_image/i.test(html) && ogImage && !ogImage.includes('telegram.org/img/t_logo');
    const displayName = pageTitle || ogTitle || '@' + clean;

    return { extra, pageTitle, actionBtn, ogTitle, ogImage, hasPhoto, displayName };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Получает имя, аватар и тип @username через MTProto (если подключён CardXabar) и t.me с умным фолбэком.
 */
async function fetchTelegramRecipientPreview(rawUsername) {
  const clean = String(rawUsername || '').replace(/^@+/, '').trim();
  if (!/^[a-zA-Z0-9_]{4,32}$/.test(clean)) {
    return {
      valid: false,
      status: 'invalid_format',
      username: clean ? '@' + clean : '',
      reason: 'Username должен содержать от 4 символов (латиница, цифры, _)'
    };
  }

  const cacheKey = clean.toLowerCase();
  const cached = recipientPreviewCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < (cached.ttlMs || RECIPIENT_CACHE_TTL_MS)) {
    return cached.data;
  }

  const savePreviewCache = (result, ttlMs = RECIPIENT_CACHE_TTL_MS) => {
    if (recipientPreviewCache.size > 500) {
      recipientPreviewCache.clear();
    }
    recipientPreviewCache.set(cacheKey, { ts: Date.now(), ttlMs, data: result });
    return result;
  };

  // 1. Самая точная проверка — прямой резолв через Telegram MTProto (если клиент авторизован)
  try {
    const mt = await CardXabarService.resolveUsername(clean);
    if (mt) {
      if (mt.valid && !mt.avatarUrl) {
        const web = await fetchWebAvatarOrPreview(clean, 1800);
        if (web && web.hasPhoto) mt.avatarUrl = web.ogImage;
      }
      return savePreviewCache(mt, RECIPIENT_CACHE_TTL_MS);
    }
  } catch (e) {}

  // 2. Фолбэк через публичную веб-визитку t.me
  const web = await fetchWebAvatarOrPreview(clean, 4500);
  if (!web) {
    return {
      valid: true,
      status: 'lookup_unavailable',
      username: '@' + clean,
      displayName: '@' + clean,
      avatarUrl: null
    };
  }

  const { extra, pageTitle, actionBtn, ogTitle, ogImage, hasPhoto, displayName } = web;
  if (/subscribers|members|подписчик|участник/i.test(extra)) {
    return savePreviewCache({
      valid: false,
      status: 'channel_or_group',
      username: '@' + clean,
      displayName,
      avatarUrl: hasPhoto ? ogImage : null,
      reason: 'Это канал или группа — укажите личный @username'
    }, RECIPIENT_CACHE_TTL_MS);
  }

  if (/^start bot$/i.test(actionBtn)) {
    return savePreviewCache({
      valid: false,
      status: 'is_bot',
      username: '@' + clean,
      displayName,
      avatarUrl: hasPhoto ? ogImage : null,
      reason: 'Это бот — звёзды и Premium дарятся личному аккаунту'
    }, RECIPIENT_CACHE_TTL_MS);
  }

  const isGenericContactCard = !ogTitle || /^Telegram:\s*(Contact|View)\s*@/i.test(ogTitle);
  if (extra || (pageTitle && !isGenericContactCard)) {
    return savePreviewCache({
      valid: true,
      status: 'ok',
      username: extra.startsWith('@') ? extra : '@' + clean,
      displayName,
      avatarUrl: hasPhoto ? ogImage : null
    }, RECIPIENT_CACHE_TTL_MS);
  }

  // Когда t.me не отдал карточку (скрыта приватностью или лимит Render) — предупреждаем, но НЕ блокируем покупку
  return savePreviewCache({
    valid: true,
    warning: true,
    status: 'unverified',
    username: '@' + clean,
    displayName: '@' + clean,
    avatarUrl: null,
    reason: 'Профиль не отобразился в веб-поиске — проверьте @username перед оплатой'
  }, 15 * 1000);
}

/**
 * Проверяет баланс TON-кошелька Fragment и уведомляет админа при падении ниже порога.
 */
async function checkLowTonBalanceAndNotify({ force = false, triggerOrderId = null } = {}) {
  if (lowTonCheckInFlight) return null;
  lowTonCheckInFlight = true;
  try {
    const balanceRes = await FragmentService.getWalletBalance();
    if (!balanceRes || !balanceRes.success) return balanceRes;

    const settings = dao.getAllSettings();
    const threshold = Math.max(0.5, Number(settings.low_ton_threshold || 5));
    const current = Number(balanceRes.balance || 0);
    const lastAlertAt = Number(settings.last_low_ton_alert_at || 0);
    const lastAlertBal = settings.last_low_ton_alert_balance !== '' ? Number(settings.last_low_ton_alert_balance) : null;
    const now = Date.now();

    if (current >= threshold) {
      if (lastAlertAt > 0) {
        dao.setSetting('last_low_ton_alert_at', '0');
        dao.setSetting('last_low_ton_alert_balance', '');
      }
      return { ...balanceRes, threshold, low: false };
    }

    const cooldownPassed = !lastAlertAt || (now - lastAlertAt) >= 4 * 60 * 60 * 1000;
    const droppedCritical = current < 1 && (lastAlertBal === null || lastAlertBal >= 1);

    if (force || cooldownPassed || droppedCritical) {
      dao.setSetting('last_low_ton_alert_at', String(now));
      dao.setSetting('last_low_ton_alert_balance', current.toFixed(3));

      const isCritical = current < 1;
      const title = isCritical
        ? '🚨 <b>КРИТИЧЕСКИ НИЗКИЙ БАЛАНС TON!</b>'
        : '⚠️ <b>Низкий баланс TON на кошельке</b>';
      const orderNote = triggerOrderId ? `\nПосле заказа: <code>#${escapeHtml(triggerOrderId)}</code>\n` : '\n';
      const criticalNote = isCritical
        ? '\n❗ <i>Меньше 1 TON — автовыдача Fragment временно не сможет отправлять заказы, клиенты будут видеть статус ожидания.</i>'
        : '\n<i>Рекомендуем пополнить кошелёк заранее, чтобы автовыдача не останавливалась.</i>';

      const msg =
        `${title}\n` +
        orderNote +
        `• Текущий остаток: <b>${current.toFixed(3)} TON</b>\n` +
        `• Порог уведомления: <b>${threshold} TON</b>\n` +
        `• Кошелёк: <code>${escapeHtml(balanceRes.address || '')}</code>` +
        criticalNote;

      for (const adminId of getAdminIds()) {
        try {
          await bot.telegram.sendMessage(adminId, msg, { parse_mode: 'HTML' });
        } catch (e) {
          console.warn('Не удалось отправить уведомление о балансе TON:', e.message);
        }
      }
    }

    return { ...balanceRes, threshold, low: true };
  } finally {
    lowTonCheckInFlight = false;
  }
}

function formatProfitReportText(profitStats, walletBalance, threshold) {
  const fmtPeriod = (label, b) => (
    `<b>${label}:</b>\n` +
    `• Заказов: <b>${b.orders}</b> (⭐ ${b.starsCount.toLocaleString('ru-RU')} · Prem: ${b.premiumCount})\n` +
    `• Оборот: <b>${formatUzs(b.revenueUzs)}</b>\n` +
    `• Себест.: ${formatUzs(b.costUzs)} → <b>Прибыль: ${formatUzs(b.profitUzs)}</b> (${b.marginPct}%)`
  );

  const balStr = walletBalance?.success
    ? `<b>${walletBalance.balanceFormatted}</b> (порог: ${threshold} TON)`
    : 'не настроен';

  return (
    `📊 <b>Статистика прибыли AbekStars</b>\n` +
    `💰 Баланс TON (Fragment): ${balStr}\n\n` +
    `${fmtPeriod('Сегодня (Ташкент)', profitStats.today)}\n\n` +
    `${fmtPeriod('За 7 дней', profitStats.week)}\n\n` +
    `${fmtPeriod('За 30 дней', profitStats.month)}\n\n` +
    `${fmtPeriod('За всё время', profitStats.all)}`
  );
}

/**
 * Безопасная отправка одного сообщения рассылки с fallback при ошибке HTML-разметки.
 */
async function sendBroadcastPayload(chatId, { text, photoFileId = null, replyMarkup = undefined }) {
  if (photoFileId) {
    try {
      return await bot.telegram.sendPhoto(chatId, photoFileId, {
        caption: text || '',
        parse_mode: 'HTML',
        reply_markup: replyMarkup
      });
    } catch (e) {
      if (e?.response?.error_code === 400 && /parse/i.test(e.message || '')) {
        return await bot.telegram.sendPhoto(chatId, photoFileId, {
          caption: text || '',
          reply_markup: replyMarkup
        });
      }
      throw e;
    }
  }

  try {
    return await bot.telegram.sendMessage(chatId, text, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: replyMarkup
    });
  } catch (e) {
    if (e?.response?.error_code === 400 && /parse/i.test(e.message || '')) {
      return await bot.telegram.sendMessage(chatId, text, {
        disable_web_page_preview: true,
        reply_markup: replyMarkup
      });
    }
    throw e;
  }
}

async function runAdminBroadcast({ text, photoFileId = null, includeOpenButton = true }) {
  if (broadcastInProgress) {
    throw new Error('Рассылка уже выполняется, дождитесь завершения');
  }
  broadcastInProgress = true;
  try {
    const users = dao.getActiveUsersForBroadcast();
    const urlToUse = WEBAPP_URL || `http://localhost:${PORT}`;
    const replyMarkup = includeOpenButton && urlToUse.startsWith('https://')
      ? { inline_keyboard: [[{ text: 'Открыть AbekStars', web_app: { url: urlToUse } }]] }
      : undefined;

    let sent = 0;
    let blocked = 0;
    let failed = 0;

    for (const u of users) {
      try {
        await sendBroadcastPayload(u.telegram_id, { text, photoFileId, replyMarkup });
        sent += 1;
      } catch (err) {
        const code = err?.response?.error_code;
        if (code === 429) {
          const waitSec = Number(err.response?.parameters?.retry_after || 2);
          await new Promise(r => setTimeout(r, (waitSec + 1) * 1000));
          try {
            await sendBroadcastPayload(u.telegram_id, { text, photoFileId, replyMarkup });
            sent += 1;
            continue;
          } catch (retryErr) {
            if (retryErr?.response?.error_code === 403) {
              dao.markUserBlocked(u.telegram_id, true);
              blocked += 1;
            } else {
              failed += 1;
            }
            continue;
          }
        }
        if (code === 403) {
          dao.markUserBlocked(u.telegram_id, true);
          blocked += 1;
        } else {
          failed += 1;
        }
      }
      await new Promise(r => setTimeout(r, 45));
    }

    return {
      total: users.length,
      sent,
      blocked,
      failed,
      broadcastStats: dao.getBroadcastStats()
    };
  } finally {
    broadcastInProgress = false;
  }
}

async function confirmAndCreditPaynetTopup(topupId, { creditedUzs, confirmedBy = 'Admin', source = 'manual', cardXabarInfo = null, skipGroupNotice = false } = {}) {
  const existing = dao.getPaynetTopup(topupId);
  if (!existing) return { ok: false, reason: 'not_found' };
  if (existing.status === 'confirmed') return { ok: false, reason: 'already_confirmed', topup: existing };

  const res = dao.confirmPaynetTopup(topupId, creditedUzs || existing.expected_card_uzs);
  if (!res.ok) return res;

  const t = res.topup;
  const userMsg =
    `💵 <b>Баланс пополнен (Paynet)!</b>\n\n` +
    `• Заявка: <code>#${escapeHtml(t.id)}</code>\n` +
    `• Внесено в терминал: <code>${formatUzs(t.cash_amount_uzs)}</code>\n` +
    `• Зачислено (-${escapeHtml(String(t.fee_pct))}%): <code>+${formatUzs(res.creditedUzs)}</code>\n` +
    `• Текущий баланс: <b>${formatUzs(res.newBalanceUzs)}</b>\n\n` +
    `Теперь можете оплатить Stars или Premium в 1 клик с баланса в Mini App.`;

  try {
    await bot.telegram.sendMessage(t.telegram_id, userMsg, { parse_mode: 'HTML' });
  } catch (e) {
    console.warn('Не удалось уведомить клиента о пополнении баланса:', e.message);
  }

  if (!skipGroupNotice) {
    const header = source === 'cardxabar'
      ? `⚡ <b>АВТОПОПОЛНЕНИЕ PAYNET (#${escapeHtml(t.id)})</b>`
      : `✅ <b>ПОПОЛНЕНИЕ PAYNET #${escapeHtml(t.id)} ЗАЧИСЛЕНО</b> (${escapeHtml(confirmedBy)})`;
    const cardLine = cardXabarInfo
      ? `💳 Приход: <code>+${formatUzs(cardXabarInfo.amount)}</code> (карта ***${escapeHtml(cardXabarInfo.cardLast4)})\n`
      : '';
    const groupMsg =
      `${header}\n\n` +
      cardLine +
      `• <b>Клиент:</b> ${escapeHtml(t.buyer_username)} (ID: <code>${t.telegram_id}</code>)\n` +
      `• <b>Внесено наличными:</b> <code>${formatUzs(t.cash_amount_uzs)}</code>\n` +
      `• <b>Зачислено на баланс:</b> <code>+${formatUzs(res.creditedUzs)}</code>\n` +
      `• <b>Новый баланс:</b> <b>${formatUzs(res.newBalanceUzs)}</b>`;

    await sendToAdminAndGroup(groupMsg).catch(() => {});
  }

  return res;
}

async function handleCardXabarPayment({ amount, cardLast4, msgId, msgDateMs }) {
  const order = dao.findOrderForCardXabarPayment(amount, msgDateMs, cardLast4);
  if (order) {
    console.log(`🎯 [CardXabar] Совпадение! +${amount} UZS -> Заказ #${order.id} (${order.recipient_username})`);
    const res = await fulfillOrder(order.id, {
      confirmedBy: 'CardXabar Auto',
      source: 'cardxabar',
      cardXabarInfo: { amount, cardLast4, msgId }
    });
    return { matched: true, orderId: order.id, res };
  }

  const topup = dao.findTopupForCardXabarPayment(amount, msgDateMs, cardLast4);
  if (topup) {
    console.log(`💵 [CardXabar] Совпадение Paynet! +${amount} UZS -> Пополнение #${topup.id} (${topup.buyer_username})`);
    const res = await confirmAndCreditPaynetTopup(topup.id, {
      creditedUzs: amount,
      confirmedBy: 'CardXabar Auto',
      source: 'cardxabar',
      cardXabarInfo: { amount, cardLast4, msgId }
    });
    return { matched: true, orderId: topup.id, type: 'paynet_topup', res };
  }

  console.log(`ℹ️ [CardXabar] Пополнение +${amount} UZS (***${cardLast4}) — подходящих активных заказов или Paynet-заявок нет.`);
  return { matched: false };
}

async function notifyAdminSessionBackup(sessionString, apiId, apiHash) {
  if (!sessionString) return;
  const admins = getAdminIds();
  const msg =
    `🔐 <b>CardXabar подключён к AbekStars!</b>\n\n` +
    `Автоподтверждение платежей по карте запущено и уже работает.\n\n` +
    `<b>Важно для Render:</b> Чтобы сессия не сбрасывалась при обновлениях сервера, сохраните эти 3 переменные в <i>Render → Environment</i>:\n` +
    `• <code>TG_API_ID</code> = <code>${escapeHtml(apiId)}</code>\n` +
    `• <code>TG_API_HASH</code> = <code>${escapeHtml(apiHash)}</code>\n` +
    `• <code>TG_SESSION</code> = <code>${escapeHtml(sessionString)}</code>`;
  for (const adminId of admins) {
    try {
      await bot.telegram.sendMessage(adminId, msg, { parse_mode: 'HTML' });
    } catch (e) {}
  }
}

// ===== API Маршруты =====

// Каталог и текущие настройки цен
app.get('/api/catalog', (req, res) => {
  const settings = dao.getAllSettings();
  const cardNum = (settings.card_number || '').replace(/\s+/g, '').trim();
  res.json({
    starPriceUzs: Number(settings.star_price_uzs || 210),
    minStars: Number(settings.min_stars || 50),
    cardNumber: cardNum,
    cardHolder: settings.card_holder || 'Uzcard / Humo (любой банк Узбекистана)',
    premium3Uzs: Number(settings.premium_3_uzs || 163000),
    premium6Uzs: Number(settings.premium_6_uzs || 220000),
    premium12Uzs: Number(settings.premium_12_uzs || 390000),
    autoConfirmEnabled: settings.auto_confirm_enabled === 'true',
    paynetEnabled: settings.paynet_enabled !== 'false',
    paynetFeePct: Number(settings.paynet_fee_pct ?? 3),
    paynetTtlMinutes: Number(settings.paynet_ttl_minutes ?? 10),
    paynetMinCashUzs: Number(settings.paynet_min_cash_uzs ?? 5000),
    paynetTarget: (settings.paynet_target || cardNum || '').trim()
  });
});

// Профиль пользователя, баланс, флаг isAdmin и активные заказы в работе
app.get('/api/user', auth, (req, res) => {
  const tgUser = req.telegramUser;
  dao.upsertUser({
    telegramId: tgUser.id,
    username: tgUser.username,
    firstName: tgUser.first_name,
    lastName: tgUser.last_name
  });
  const user = dao.getUser(tgUser.id);
  const activeOrders = dao.getUserActiveOrders(tgUser.id);
  const activeTopups = dao.getUserActiveTopups(tgUser.id);
  const recentTopups = dao.getUserTopups(tgUser.id, 10);
  res.json({
    user,
    balanceUzs: Number(user?.balance_uzs || 0),
    isAdmin: isAdmin(tgUser.id),
    activeOrders,
    activeTopups,
    recentTopups
  });
});

// Предпросмотр получателя по @username (имя, аватарка, проверка на бота/канал)
app.get('/api/recipient-preview', auth, async (req, res) => {
  try {
    const username = String(req.query.username || '').trim();
    if (!username) {
      return res.status(400).json({ valid: false, status: 'empty', reason: 'Укажите @username' });
    }
    const preview = await fetchTelegramRecipientPreview(username);
    res.json(preview);
  } catch (err) {
    res.json({ valid: true, status: 'lookup_unavailable', username: '@' + String(req.query.username || '').replace(/^@+/, '') });
  }
});

// Админ-панель: сводка данных, статистика прибыли, баланс TON и ожидающие заказы
app.get('/api/admin/info', auth, requireAdmin, async (req, res) => {
  const settings = dao.getAllSettings();
  const stats = dao.getStats();
  const profitStats = dao.getProfitStats(settings);
  const broadcastStats = dao.getBroadcastStats();
  const pendingOrders = dao.getPendingOrders();
  const pendingTopups = dao.getAdminTopups(25);
  const usersWithBalance = dao.getUsersWithBalance(30);
  const fragmentConfig = FragmentService.getConfig();
  const cardXabarStatus = CardXabarService.getStatus();
  const walletBalance = await Promise.race([
    FragmentService.getWalletBalance(),
    new Promise(resolve => setTimeout(() => resolve({ success: false, balance: 0, error: 'Таймаут' }), 4000))
  ]);
  res.json({
    settings,
    stats,
    profitStats,
    broadcastStats,
    walletBalance,
    pendingOrders,
    pendingTopups,
    usersWithBalance,
    fragmentConfig,
    cardXabarStatus
  });
});

// Админ-панель: проверка актуального баланса TON-кошелька
app.get('/api/admin/ton-balance', auth, requireAdmin, async (req, res) => {
  const settings = dao.getAllSettings();
  const threshold = Number(settings.low_ton_threshold || 5);
  const balance = await FragmentService.getWalletBalance();
  res.json({ ...balance, threshold });
});

// Админ-панель: тестовая рассылка самому себе (предпросмотр)
app.post('/api/admin/broadcast/test', auth, requireAdmin, async (req, res) => {
  try {
    const text = String(req.body?.text || '').trim();
    const includeOpenButton = req.body?.includeOpenButton !== false;
    if (!text) return res.status(400).json({ error: 'Введите текст сообщения для рассылки' });

    const urlToUse = WEBAPP_URL || `http://localhost:${PORT}`;
    const replyMarkup = includeOpenButton && urlToUse.startsWith('https://')
      ? { inline_keyboard: [[{ text: 'Открыть AbekStars', web_app: { url: urlToUse } }]] }
      : undefined;

    await sendBroadcastPayload(req.telegramUser.id, { text, replyMarkup });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Ошибка отправки теста' });
  }
});

// Админ-панель: запуск рассылки по базе пользователей бота
app.post('/api/admin/broadcast/send', auth, requireAdmin, async (req, res) => {
  try {
    const text = String(req.body?.text || '').trim();
    const includeOpenButton = req.body?.includeOpenButton !== false;
    if (!text) return res.status(400).json({ error: 'Введите текст сообщения для рассылки' });

    const result = await runAdminBroadcast({ text, includeOpenButton });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Ошибка рассылки' });
  }
});

// Админ-панель: сохранение настроек из Mini App (включая Fragment, себестоимость и автоподтверждение)
app.post('/api/admin/update-settings', auth, requireAdmin, async (req, res) => {
  const {
    starPriceUzs,
    minStars,
    cardNumber,
    cardHolder,
    premium3Uzs,
    premium6Uzs,
    premium12Uzs,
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
  } = req.body;

  if (starPriceUzs) dao.setSetting('star_price_uzs', String(starPriceUzs));
  if (minStars) dao.setSetting('min_stars', String(minStars));
  if (cardNumber !== undefined) dao.setSetting('card_number', String(cardNumber || '').replace(/\s+/g, '').trim());
  if (cardHolder) dao.setSetting('card_holder', String(cardHolder));
  if (premium3Uzs) dao.setSetting('premium_3_uzs', String(premium3Uzs));
  if (premium6Uzs) dao.setSetting('premium_6_uzs', String(premium6Uzs));
  if (premium12Uzs) dao.setSetting('premium_12_uzs', String(premium12Uzs));
  if (ordersChatId !== undefined) dao.setSetting('orders_chat_id', String(ordersChatId).trim());
  if (autoConfirmEnabled !== undefined) dao.setSetting('auto_confirm_enabled', String(autoConfirmEnabled));
  if (lowTonThreshold !== undefined && lowTonThreshold !== '') dao.setSetting('low_ton_threshold', String(lowTonThreshold));
  if (costStarUzs !== undefined && costStarUzs !== '') dao.setSetting('cost_star_uzs', String(costStarUzs));
  if (costPrem3Uzs !== undefined && costPrem3Uzs !== '') dao.setSetting('cost_prem_3_uzs', String(costPrem3Uzs));
  if (costPrem6Uzs !== undefined && costPrem6Uzs !== '') dao.setSetting('cost_prem_6_uzs', String(costPrem6Uzs));
  if (costPrem12Uzs !== undefined && costPrem12Uzs !== '') dao.setSetting('cost_prem_12_uzs', String(costPrem12Uzs));

  if (paynetEnabled !== undefined) dao.setSetting('paynet_enabled', String(paynetEnabled));
  if (paynetFeePct !== undefined && paynetFeePct !== '') dao.setSetting('paynet_fee_pct', String(paynetFeePct));
  if (paynetTtlMinutes !== undefined && paynetTtlMinutes !== '') dao.setSetting('paynet_ttl_minutes', String(paynetTtlMinutes));
  if (paynetMinCashUzs !== undefined && paynetMinCashUzs !== '') dao.setSetting('paynet_min_cash_uzs', String(paynetMinCashUzs));
  if (paynetTarget !== undefined) dao.setSetting('paynet_target', String(paynetTarget).trim());
  if (paynetCards !== undefined) dao.setSetting('paynet_cards', String(paynetCards).trim());

  // Настройки Fragment и W5-кошелька
  const prevMnemonic = (dao.getSetting('fragment_mnemonics') || '').trim();
  if (fragmentEnabled !== undefined) dao.setSetting('fragment_enabled', String(fragmentEnabled));
  if (fragmentPhone !== undefined) dao.setSetting('fragment_phone', String(fragmentPhone));
  if (fragmentMnemonics !== undefined) {
    const cleanMnemonic = String(fragmentMnemonics || '').trim().replace(/\s+/g, ' ');
    dao.setSetting('fragment_mnemonics', cleanMnemonic);
    if (cleanMnemonic.split(' ').filter(Boolean).length >= 12) {
      try {
        const derivedAddr = await FragmentService.deriveW5AddressFromMnemonic(cleanMnemonic);
        if (derivedAddr) {
          dao.setSetting('fragment_wallet_address', derivedAddr);
          if (cleanMnemonic !== prevMnemonic && req.telegramUser?.id) {
            bot.telegram.sendMessage(
              req.telegramUser.id,
              `🔐 <b>Кошелёк TON (W5) для AbekStars сохранён!</b>\n\n` +
              `• Адрес для пополнения TON:\n<code>${escapeHtml(derivedAddr)}</code>\n\n` +
              `• Переменная для Render (чтобы не потерять при редеплое):\n<code>TON_MNEMONIC=${escapeHtml(cleanMnemonic)}</code>`,
              { parse_mode: 'HTML' }
            ).catch(() => {});
          }
        }
      } catch (e) {
        console.warn('⚠️ Не удалось вычислить W5-адрес из seed-фразы:', e.message);
      }
    } else if (!cleanMnemonic) {
      dao.setSetting('fragment_wallet_address', '');
    }
  }
  if (fragmentApiKey !== undefined) {
    dao.setSetting('fragment_api_key', String(fragmentApiKey).trim());
  }

  res.json({
    success: true,
    settings: dao.getAllSettings(),
    fragmentConfig: FragmentService.getConfig(),
    cardXabarStatus: CardXabarService.getStatus()
  });
});

// ===== API авторизации слушателя CardXabar (Admin) =====
app.get('/api/admin/cardxabar/status', auth, requireAdmin, (req, res) => {
  res.json(CardXabarService.getStatus());
});

app.get('/api/admin/cardxabar/export', auth, requireAdmin, (req, res) => {
  const settings = dao.getAllSettings();
  const apiId = process.env.TG_API_ID || settings.tg_api_id || '';
  const apiHash = process.env.TG_API_HASH || settings.tg_api_hash || '';
  const sessionString = process.env.TG_SESSION || settings.tg_session_string || '';
  res.json({ apiId, apiHash, sessionString });
});

app.post('/api/admin/cardxabar/auth-phone', auth, requireAdmin, async (req, res) => {
  try {
    const { apiId, apiHash, phone } = req.body;
    const result = await CardXabarService.startPhoneAuth(apiId, apiHash, phone);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/cardxabar/auth-code', auth, requireAdmin, async (req, res) => {
  try {
    const { code } = req.body;
    const result = await CardXabarService.submitPhoneCode(code);
    if (result.sessionString) {
      notifyAdminSessionBackup(result.sessionString, dao.getSetting('tg_api_id'), dao.getSetting('tg_api_hash'));
    }
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/cardxabar/auth-qr', auth, requireAdmin, async (req, res) => {
  try {
    const { apiId, apiHash } = req.body;
    const result = await CardXabarService.startQrAuth(apiId, apiHash);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/cardxabar/auth-password', auth, requireAdmin, async (req, res) => {
  try {
    const { password } = req.body;
    const result = await CardXabarService.submitPassword(password);
    if (result.sessionString) {
      notifyAdminSessionBackup(result.sessionString, dao.getSetting('tg_api_id'), dao.getSetting('tg_api_hash'));
    }
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/cardxabar/disconnect', auth, requireAdmin, async (req, res) => {
  try {
    await CardXabarService.disconnect();
    res.json({ success: true, status: CardXabarService.getStatus() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Админ-панель: генерация нового чистого TON-кошелька (24 слова)
app.post('/api/admin/generate-wallet', auth, requireAdmin, async (req, res) => {
  try {
    const wallet = await FragmentService.generateNewWallet();
    res.json(wallet);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Админ-панель: запуск авторизации Fragment
app.post('/api/admin/fragment-auth', auth, requireAdmin, async (req, res) => {
  try {
    const { phone, mnemonics, apiKey } = req.body;
    const result = await FragmentService.authenticate({ phone, mnemonics, apiKey });
    if (result.success) {
      res.json({ success: true, message: result.message, config: FragmentService.getConfig() });
    } else {
      res.status(400).json({ error: result.error });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Админ-панель: подтверждение / повтор Fragment / ручная выдача / отклонение заказа
app.post('/api/admin/order-action', auth, requireAdmin, async (req, res) => {
  const { orderId, action } = req.body;
  const order = dao.getOrder(orderId);

  if (!order) {
    return res.status(404).json({ error: 'Заказ не найден' });
  }

  const adminName = req.telegramUser?.username ? '@' + req.telegramUser.username : 'Admin';

  if (action === 'confirm' || action === 'retry') {
    const fulfilled = await fulfillOrder(orderId, {
      confirmedBy: adminName,
      source: action === 'retry' ? 'retry' : 'manual',
      skipGroupNotice: false
    });
    if (!fulfilled.ok && fulfilled.reason === 'already_confirmed') {
      return res.json({ success: true, status: 'confirmed', alreadyConfirmed: true });
    }
    return res.json({
      success: true,
      status: fulfilled.order?.status || 'paid_processing',
      fragment: fulfilled.fragment
    });
  } else if (action === 'manual_done') {
    const doneRes = await completeOrderManually(orderId);
    if (!doneRes.ok && doneRes.reason === 'already_confirmed') {
      return res.json({ success: true, status: 'confirmed', alreadyConfirmed: true });
    }
    return res.json({ success: true, status: 'confirmed' });
  } else if (action === 'reject') {
    dao.updateOrderStatus(orderId, 'rejected');

    const clientMsg =
      `<b>Заказ #${escapeHtml(order.id)} отклонён</b>\n\n` +
      `Оплата не была обнаружена или произошла ошибка.\n` +
      `Если вы совершили перевод, свяжитесь с поддержкой.`;

    try {
      await bot.telegram.sendMessage(order.telegram_id, clientMsg, { parse_mode: 'HTML' });
    } catch (e) {
      console.warn('Не удалось уведомить клиента:', e.message);
    }

    return res.json({ success: true, status: 'rejected' });
  }

  res.status(400).json({ error: 'Неизвестное действие' });
});

// Админ-панель: подтверждение / отклонение пополнения Paynet
app.post('/api/admin/topup-action', auth, requireAdmin, async (req, res) => {
  const { topupId, action, customAmount } = req.body || {};
  const topup = dao.getPaynetTopup(topupId);
  if (!topup) {
    return res.status(404).json({ error: 'Заявка на пополнение не найдена' });
  }

  const adminName = req.telegramUser?.username ? '@' + req.telegramUser.username : 'Admin';
  if (action === 'confirm') {
    const amountToCredit = customAmount && Number(customAmount) > 0
      ? Math.round(Number(customAmount))
      : Number(topup.expected_card_uzs);
    const result = await confirmAndCreditPaynetTopup(topupId, {
      creditedUzs: amountToCredit,
      confirmedBy: adminName,
      source: 'manual'
    });
    if (!result.ok && result.reason === 'already_confirmed') {
      return res.json({ success: true, alreadyConfirmed: true, topup: result.topup });
    }
    return res.json({ success: true, topup: result.topup, newBalanceUzs: result.newBalanceUzs });
  }

  if (action === 'reject') {
    if (topup.status === 'confirmed') {
      return res.status(400).json({ error: 'Заявка уже зачислена' });
    }
    dao.updatePaynetTopupStatus(topupId, 'rejected');
    try {
      await bot.telegram.sendMessage(
        topup.telegram_id,
        `❌ <b>Заявка Paynet #${escapeHtml(topup.id)} отклонена</b>\n\nЗачисление не обнаружено. Если вы уже внесли наличные, свяжитесь с администратором.`,
        { parse_mode: 'HTML' }
      );
    } catch (e) {}
    return res.json({ success: true, status: 'rejected' });
  }

  res.status(400).json({ error: 'Неизвестное действие' });
});

// Админ-панель: ручная корректировка баланса пользователя
app.post('/api/admin/user-balance', auth, requireAdmin, async (req, res) => {
  const { identifier, deltaUzs, note } = req.body || {};
  const user = dao.getUserByUsernameOrId(identifier);
  if (!user) {
    return res.status(404).json({ error: 'Пользователь не найден в базе (он должен хотя бы раз открыть бот или Mini App)' });
  }
  const delta = Math.round(Number(deltaUzs));
  if (!Number.isFinite(delta) || delta === 0) {
    return res.status(400).json({ error: 'Укажите ненулевую сумму (например +10000 или -5000)' });
  }

  const adj = dao.adjustUserBalance(user.telegram_id, delta, 'admin_manual', String(note || ''));
  const sign = adj.delta >= 0 ? '+' : '';
  try {
    await bot.telegram.sendMessage(
      user.telegram_id,
      `💼 <b>Изменение баланса в AbekStars</b>\n\n• Операция: <code>${sign}${formatUzs(adj.delta)}</code>\n• Текущий баланс: <b>${formatUzs(adj.newBalance)}</b>` +
      (note ? `\n• Комментарий: ${escapeHtml(String(note))}` : ''),
      { parse_mode: 'HTML' }
    );
  } catch (e) {}

  res.json({
    success: true,
    user: dao.getUser(user.telegram_id),
    newBalanceUzs: adj.newBalance
  });
});

// Пополнение баланса наличными через Paynet (таймер 10 минут сразу при выдаче карты)
app.post('/api/topups/paynet/create', auth, (req, res) => {
  try {
    const tgUser = req.telegramUser;
    const settings = dao.getAllSettings();
    if (settings.paynet_enabled === 'false') {
      return res.status(400).json({ error: 'Пополнение через Paynet временно отключено' });
    }

    const minCash = Math.max(1000, Number(settings.paynet_min_cash_uzs || 5000));
    const feePct = Math.max(0, Math.min(20, Number(settings.paynet_fee_pct ?? 3)));
    const ttlMin = Math.max(3, Math.min(30, Number(settings.paynet_ttl_minutes ?? 10)));
    const cashAmount = Math.round(Number(req.body?.cashAmount || 0));

    if (!Number.isFinite(cashAmount) || cashAmount < minCash) {
      return res.status(400).json({ error: `Минимальная сумма внесения: ${formatUzs(minCash)}` });
    }
    if (cashAmount > 10000000) {
      return res.status(400).json({ error: 'Максимальная сумма за один чек: 10 000 000 сум' });
    }
    if (cashAmount % 1000 !== 0) {
      return res.status(400).json({ error: 'Сумма для банкомата должна быть кратна 1 000 сум' });
    }

    dao.upsertUser({
      telegramId: tgUser.id,
      username: tgUser.username,
      firstName: tgUser.first_name,
      lastName: tgUser.last_name
    });

    const reusable = dao.findReusableAwaitingPaynetTopup(tgUser.id, cashAmount);
    if (reusable) {
      const remainingSec = Math.max(0, Math.floor((Date.parse(reusable.expires_at) - Date.now()) / 1000));
      return res.json({
        success: true,
        reused: true,
        topup: { ...reusable, remainingSec }
      });
    }

    const slot = dao.allocatePaynetTopupSlot({ cashAmount, feePct, settings, minCash });
    if (!slot.ok) {
      if (slot.code === 'NO_CARD') {
        return res.status(400).json({ error: slot.error, code: 'NO_CARD' });
      }
      return res.status(409).json({
        error: `Сумма ${formatUzs(cashAmount)} сейчас занята другим пополнением`,
        code: 'SUM_BUSY',
        retryAfterSec: slot.retryAfterSec,
        suggestedAmounts: slot.suggestedAmounts
      });
    }

    const topupId = 'PN-' + Math.floor(100000 + Math.random() * 900000);
    const expiresAt = new Date(Date.now() + ttlMin * 60 * 1000).toISOString();

    dao.createPaynetTopup({
      id: topupId,
      telegramId: tgUser.id,
      buyerUsername: tgUser.username ? '@' + tgUser.username : tgUser.first_name,
      cashAmountUzs: cashAmount,
      feePct,
      expectedCardUzs: slot.expectedCardUzs,
      cardNumber: slot.cardNumber,
      cardLast4: slot.cardLast4,
      paynetTarget: slot.displayTarget,
      expiresAt
    });

    const topup = dao.getPaynetTopup(topupId);
    res.json({
      success: true,
      topup: {
        ...topup,
        remainingSec: ttlMin * 60
      }
    });
  } catch (err) {
    console.error('Ошибка создания Paynet-пополнения:', err);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

app.get('/api/topups/:id/status', auth, (req, res) => {
  const topup = dao.getPaynetTopup(req.params.id);
  if (!topup) {
    return res.status(404).json({ error: 'Заявка не найдена' });
  }
  if (Number(topup.telegram_id) !== Number(req.telegramUser.id) && !isAdmin(req.telegramUser.id)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  const remainingSec = topup.status === 'awaiting_payment'
    ? Math.max(0, Math.floor((Date.parse(topup.expires_at) - Date.now()) / 1000))
    : 0;
  const user = dao.getUser(topup.telegram_id);
  res.json({
    id: topup.id,
    status: topup.status,
    cashAmountUzs: topup.cash_amount_uzs,
    feePct: topup.fee_pct,
    expectedCardUzs: topup.expected_card_uzs,
    creditedUzs: topup.credited_uzs,
    cardNumber: topup.card_number,
    paynetTarget: topup.paynet_target || topup.card_number,
    expiresAt: topup.expires_at,
    remainingSec,
    balanceUzs: Number(user?.balance_uzs || 0)
  });
});

app.post('/api/topups/:id/cancel', auth, (req, res) => {
  const topup = dao.getPaynetTopup(req.params.id);
  if (!topup) return res.status(404).json({ error: 'Заявка не найдена' });
  if (Number(topup.telegram_id) !== Number(req.telegramUser.id) && !isAdmin(req.telegramUser.id)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  if (topup.status === 'awaiting_payment') {
    dao.updatePaynetTopupStatus(topup.id, 'cancelled');
  }
  res.json({ success: true, status: dao.getPaynetTopup(topup.id)?.status });
});

app.post('/api/topups/:id/paid', auth, async (req, res) => {
  try {
    const topup = dao.getPaynetTopup(req.params.id);
    if (!topup) return res.status(404).json({ error: 'Заявка не найдена' });
    if (Number(topup.telegram_id) !== Number(req.telegramUser.id) && !isAdmin(req.telegramUser.id)) {
      return res.status(403).json({ error: 'Доступ запрещён' });
    }
    if (topup.status === 'confirmed') {
      const user = dao.getUser(topup.telegram_id);
      return res.json({ success: true, alreadyConfirmed: true, topup, balanceUzs: Number(user?.balance_uzs || 0) });
    }

    const wasNotPending = topup.status !== 'pending';
    if (topup.status === 'awaiting_payment' || topup.status === 'expired') {
      dao.updatePaynetTopupStatus(topup.id, 'pending');
    }
    const updated = dao.getPaynetTopup(topup.id);

    if (wasNotPending) {
      const recentCx = dao.getRecentCardXabarLogs(3)
        .map(l => `• +${formatUzs(l.amount)} (***${l.card_last4 || '----'})`)
        .join('\n');
      const msg =
        `💵 <b>ЗАЯВКА PAYNET #${escapeHtml(updated.id)}</b>\n\n` +
        `• <b>Клиент:</b> ${escapeHtml(updated.buyer_username)} (ID: <code>${updated.telegram_id}</code>)\n` +
        `• <b>Внесено купюрами:</b> <code>${formatUzs(updated.cash_amount_uzs)}</code>\n` +
        `• <b>Ожидается на карту (-${updated.fee_pct}%):</b> <code>${formatUzs(updated.expected_card_uzs)}</code>\n` +
        `• <b>Реквизиты:</b> <code>${escapeHtml(updated.paynet_target || updated.card_number)}</code>\n` +
        (recentCx ? `\n<i>Последние чеки CardXabar:</i>\n${recentCx}` : '\n<i>Ожидает зачисления / проверки</i>');

      await sendToAdminAndGroup(msg, {
        reply_markup: {
          inline_keyboard: [[
            { text: `✅ Зачислить ${formatUzs(updated.expected_card_uzs)}`, callback_data: `topup_confirm_${updated.id}` },
            { text: '❌ Отклонить', callback_data: `topup_reject_${updated.id}` }
          ]]
        }
      });
    }

    res.json({ success: true, topup: updated });
  } catch (err) {
    console.error('Ошибка проверки Paynet:', err);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// Мгновенная оплата заказа с внутреннего баланса пользователя
app.post('/api/orders/pay-with-balance', auth, async (req, res) => {
  try {
    const { recipientUsername, type, amount, tonMemo } = req.body || {};
    const tgUser = req.telegramUser;
    const settings = dao.getAllSettings();

    let calc, rec;
    try {
      calc = calculateBasePrice(type, amount, settings);
      rec = validateAndFormatRecipient(type, recipientUsername, tonMemo);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }

    dao.upsertUser({
      telegramId: tgUser.id,
      username: tgUser.username,
      firstName: tgUser.first_name,
      lastName: tgUser.last_name
    });

    const { basePriceUzs, normalizedAmount, itemDescription } = calc;
    const orderId = 'AS-' + Math.floor(100000 + Math.random() * 900000);
    const deb = dao.debitUserBalanceIfEnough(tgUser.id, basePriceUzs, 'order_payment', orderId);
    if (!deb.ok) {
      return res.status(400).json({ error: `Недостаточно средств на балансе (${formatUzs(deb.balance)} из ${formatUzs(basePriceUzs)})` });
    }

    const costUzs = calculateCostUzs(type, normalizedAmount, settings);
    const cardNumber = (settings.card_number || '').trim();

    dao.createOrder({
      id: orderId,
      telegramId: tgUser.id,
      buyerUsername: tgUser.username ? '@' + tgUser.username : tgUser.first_name,
      recipientUsername: rec.fullRecipient,
      type,
      amount: normalizedAmount,
      priceUzs: basePriceUzs,
      basePriceUzs,
      cardPayUzs: 0,
      balanceUsedUzs: basePriceUzs,
      costUzs,
      cardNumber,
      status: 'paid_processing',
      senderComment: 'Оплачено с баланса в боте',
      paymentSource: 'balance',
      tonMemo: rec.cleanMemo
    });

    const fulfilled = await fulfillOrder(orderId, {
      confirmedBy: 'Balance',
      source: 'balance',
      balanceAlreadyDebited: true
    });

    const freshOrder = dao.getOrder(orderId);
    res.json({
      success: true,
      newBalanceUzs: deb.newBalance,
      order: {
        ...freshOrder,
        itemDescription,
        priceUzs: basePriceUzs,
        recipientUsername: rec.fullRecipient
      },
      deliveryState: fulfilled.order?.status || 'paid_processing'
    });
  } catch (err) {
    console.error('Ошибка оплаты с баланса:', err);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// Шаг 1 оформления заказа: резервирование точной суммы («копеек») до перевода
app.post('/api/orders/prepare', auth, (req, res) => {
  try {
    const { recipientUsername, type, amount, tonMemo, useBalance } = req.body;
    const tgUser = req.telegramUser;

    const settings = dao.getAllSettings();
    let calc, rec;
    try {
      calc = calculateBasePrice(type, amount, settings);
      rec = validateAndFormatRecipient(type, recipientUsername, tonMemo);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }

    const { basePriceUzs, normalizedAmount, itemDescription } = calc;
    const { fullRecipient, cleanMemo } = rec;
    const autoConfirm = settings.auto_confirm_enabled === 'true';
    const cardNumber = (settings.card_number || '').trim();
    if (!cardNumber) {
      return res.status(400).json({ error: 'Карта для оплаты ещё не указана администратором' });
    }

    let balanceUsed = 0;
    if (useBalance) {
      const u = dao.getUser(tgUser.id);
      const avail = Number(u?.balance_uzs || 0);
      if (avail > 0 && avail < basePriceUzs) {
        balanceUsed = Math.min(avail, Math.max(0, basePriceUzs - 1000));
      }
    }

    const cardDueBase = basePriceUzs - balanceUsed;

    const existing = dao.findReusableAwaitingOrder({
      telegramId: tgUser.id,
      type,
      amount: normalizedAmount,
      recipientUsername: fullRecipient,
      basePriceUzs,
      balanceUsedUzs: balanceUsed,
      tonMemo: cleanMemo
    });

    if (existing) {
      const cardPay = Number(existing.card_pay_uzs || 0) > 0 ? Number(existing.card_pay_uzs) : Number(existing.price_uzs);
      return res.json({
        success: true,
        autoConfirm,
        order: {
          id: existing.id,
          priceUzs: cardPay,
          totalPriceUzs: existing.price_uzs,
          balanceUsedUzs: Number(existing.balance_used_uzs || 0),
          basePriceUzs: cardDueBase,
          deltaUzs: cardPay - cardDueBase,
          itemDescription,
          cardNumber: existing.card_number,
          recipientUsername: existing.recipient_username,
          tonMemo: existing.ton_memo || '',
          status: existing.status
        }
      });
    }

    const cardPayUzs = autoConfirm ? dao.allocateUniquePrice(cardDueBase) : cardDueBase;
    const totalPriceUzs = balanceUsed + cardPayUzs;
    const costUzs = calculateCostUzs(type, normalizedAmount, settings);
    const orderId = 'AS-' + Math.floor(100000 + Math.random() * 900000);

    dao.createOrder({
      id: orderId,
      telegramId: tgUser.id,
      buyerUsername: tgUser.username ? '@' + tgUser.username : tgUser.first_name,
      recipientUsername: fullRecipient,
      type,
      amount: normalizedAmount,
      priceUzs: totalPriceUzs,
      basePriceUzs,
      cardPayUzs,
      balanceUsedUzs: balanceUsed,
      costUzs,
      cardNumber,
      status: 'awaiting_payment',
      senderComment: '',
      tonMemo: cleanMemo
    });

    res.json({
      success: true,
      autoConfirm,
      order: {
        id: orderId,
        priceUzs: cardPayUzs,
        totalPriceUzs,
        balanceUsedUzs: balanceUsed,
        basePriceUzs: cardDueBase,
        deltaUzs: cardPayUzs - cardDueBase,
        itemDescription,
        cardNumber,
        recipientUsername: fullRecipient,
        tonMemo: cleanMemo,
        status: 'awaiting_payment'
      }
    });
  } catch (err) {
    console.error('Ошибка подготовки заказа:', err);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// Шаг 2: клиент нажал «Я оплатил» — перевод в pending и уведомление админа (если ещё не автоподтверждён)
app.post('/api/orders/:id/paid', auth, async (req, res) => {
  try {
    const orderId = req.params.id;
    const { senderComment } = req.body || {};
    const order = dao.getOrder(orderId);

    if (!order) {
      return res.status(404).json({ error: 'Заказ не найден' });
    }
    if (Number(order.telegram_id) !== Number(req.telegramUser.id) && !isAdmin(req.telegramUser.id)) {
      return res.status(403).json({ error: 'Доступ запрещён' });
    }

    if (order.status === 'confirmed') {
      return res.json({ success: true, alreadyConfirmed: true, order });
    }

    const wasAwaiting = order.status === 'awaiting_payment';
    dao.markOrderPaidByUser(orderId, String(senderComment || '').trim());
    const updatedOrder = dao.getOrder(orderId);

    if (wasAwaiting) {
      await notifyAdminsOfPendingOrder(updatedOrder);
    }

    res.json({ success: true, order: updatedOrder });
  } catch (err) {
    console.error('Ошибка отметки оплаты:', err);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// Проверка статуса заказа в реальном времени (для модалки автооплаты)
app.get('/api/orders/:id/status', auth, (req, res) => {
  const order = dao.getOrder(req.params.id);
  if (!order) {
    return res.status(404).json({ error: 'Заказ не найден' });
  }
  if (Number(order.telegram_id) !== Number(req.telegramUser.id) && !isAdmin(req.telegramUser.id)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  const effectiveCardPay = Number(order.card_pay_uzs || 0) > 0 ? Number(order.card_pay_uzs) : Number(order.price_uzs);
  res.json({
    id: order.id,
    status: order.status,
    priceUzs: effectiveCardPay,
    totalPriceUzs: order.price_uzs,
    balanceUsedUzs: Number(order.balance_used_uzs || 0),
    paymentSource: order.payment_source || 'manual'
  });
});

// Совместимый эндпоинт прямого создания заказа (если вызван без prepare)
app.post('/api/create-order', auth, async (req, res) => {
  try {
    const { recipientUsername, type, amount, senderComment, orderId: preparedId, tonMemo } = req.body;
    const tgUser = req.telegramUser;

    if (preparedId) {
      const existing = dao.getOrder(preparedId);
      if (existing && Number(existing.telegram_id) === Number(tgUser.id)) {
        if (existing.status === 'confirmed') {
          return res.json({ success: true, alreadyConfirmed: true, order: existing });
        }
        const wasAwaiting = existing.status === 'awaiting_payment';
        dao.markOrderPaidByUser(preparedId, String(senderComment || '').trim());
        const updated = dao.getOrder(preparedId);
        if (wasAwaiting) await notifyAdminsOfPendingOrder(updated);
        const itemDescription = formatOrderItemDesc(existing.type, existing.amount);
        return res.json({
          success: true,
          order: {
            id: updated.id,
            priceUzs: updated.price_uzs,
            itemDescription,
            cardNumber: updated.card_number,
            recipientUsername: updated.recipient_username,
            status: updated.status
          }
        });
      }
    }

    const settings = dao.getAllSettings();
    let calc, rec;
    try {
      calc = calculateBasePrice(type, amount, settings);
      rec = validateAndFormatRecipient(type, recipientUsername, tonMemo);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }

    const { fullRecipient, cleanMemo } = rec;
    const { basePriceUzs, normalizedAmount, itemDescription } = calc;
    const autoConfirm = settings.auto_confirm_enabled === 'true';
    const priceUzs = autoConfirm ? dao.allocateUniquePrice(basePriceUzs) : basePriceUzs;
    const costUzs = calculateCostUzs(type, normalizedAmount, settings);
    const orderId = 'AS-' + Math.floor(100000 + Math.random() * 900000);
    const cardNumber = (settings.card_number || '').trim();
    if (!cardNumber) {
      return res.status(400).json({ error: 'Карта для оплаты ещё не указана администратором' });
    }

    dao.createOrder({
      id: orderId,
      telegramId: tgUser.id,
      buyerUsername: tgUser.username ? '@' + tgUser.username : tgUser.first_name,
      recipientUsername: fullRecipient,
      type,
      amount: normalizedAmount,
      priceUzs,
      basePriceUzs,
      costUzs,
      cardNumber,
      status: 'pending',
      senderComment,
      tonMemo: cleanMemo
    });

    await notifyAdminsOfPendingOrder(dao.getOrder(orderId));

    res.json({
      success: true,
      order: {
        id: orderId,
        priceUzs,
        itemDescription,
        cardNumber,
        recipientUsername: fullRecipient,
        status: 'pending'
      }
    });

  } catch (err) {
    console.error('Ошибка создания заказа:', err);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// История заказов пользователя и текущие заказы в работе
app.get('/api/orders', auth, (req, res) => {
  const orders = dao.getUserOrders(req.telegramUser.id);
  const activeOrders = dao.getUserActiveOrders(req.telegramUser.id);
  res.json({ orders, activeOrders });
});

// ===== БОТ: Команды и Кнопки =====

// Сохраняем в базу всех пользователей, взаимодействующих с ботом в ЛС (для рассылки и учёта)
bot.use(async (ctx, next) => {
  try {
    if (ctx.chat?.type === 'private' && ctx.from?.id && !ctx.from.is_bot) {
      dao.upsertUser({
        telegramId: ctx.from.id,
        username: ctx.from.username,
        firstName: ctx.from.first_name,
        lastName: ctx.from.last_name
      });
    }
  } catch (e) {}
  return next();
});

// Команда /start
bot.start(async (ctx) => {
  const urlToUse = WEBAPP_URL || `http://localhost:${PORT}`;
  const userNick = ctx.from?.username
    ? '@' + ctx.from.username
    : (ctx.from?.first_name || 'друг');

  const welcomeText =
    `Привет, <b>${escapeHtml(userNick)}</b>! <tg-emoji emoji-id="5226775277094347795">👋</tg-emoji>\n\n` +
    `Здесь вы можете быстро приобрести <b>Telegram Stars</b> и <b>Premium</b> подписку на свой аккаунт за сумы.\n\n` +
    `• Доставка за пару секунд\n` +
    `• Оплата в сумах (Uzcard / Humo)\n` +
    `• Без входа в аккаунт и паролей — отправка подарком по @username\n` +
    `• Автоматическое подтверждение и выдача 24/7\n\n` +
    `Нажмите кнопку ниже, чтобы открыть магазин:`;

  await ctx.reply(welcomeText, {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [{ text: 'Открыть AbekStars', web_app: { url: urlToUse } }]
      ]
    }
  });
});

// Команда /setgroup — Привязка группы для получения заказов
bot.command('setgroup', async (ctx) => {
  const userId = ctx.from.id;
  const chatType = ctx.chat.type;

  if (!isAdmin(userId)) {
    return ctx.reply('Команда доступна только администратору.');
  }

  if (chatType !== 'group' && chatType !== 'supergroup') {
    return ctx.reply('Эту команду нужно отправить внутри группы, в которую добавлен бот.');
  }

  const groupId = ctx.chat.id;
  dao.setSetting('orders_chat_id', String(groupId));

  ctx.reply(
    `<b>Группа успешно привязана к AbekStars!</b>\n\n` +
    `ID группы: <code>${groupId}</code>\n` +
    `Все новые заказы будут автоматически прилетать в этот чат с кнопками подтверждения.`,
    { parse_mode: 'HTML' }
  );
});

// Команда /admin — Управление ценами в боте
bot.command('admin', async (ctx) => {
  const userId = ctx.from.id;

  if (!isAdmin(userId)) {
    return ctx.reply('Доступ ограничен.');
  }

  addAdmin(userId);

  const settings = dao.getAllSettings();
  const starPrice = settings.star_price_uzs || '210';
  const prem3 = settings.premium_3_uzs || '163000';
  const prem6 = settings.premium_6_uzs || '220000';
  const prem12 = settings.premium_12_uzs || '390000';
  const card = settings.card_number || 'Не указана (укажите в Админке)';
  const group = settings.orders_chat_id || 'Личные сообщения админам (группа не привязана)';

  const text = 
    `<b>Панель управления AbekStars</b>\n\n` +
    `Текущие тарифы:\n` +
    `• 1 звезда: <b>${starPrice} сум</b>\n` +
    `• Premium 3 мес: <b>${formatUzs(prem3)}</b>\n` +
    `• Premium 6 мес: <b>${formatUzs(prem6)}</b>\n` +
    `• Premium 12 мес: <b>${formatUzs(prem12)}</b>\n` +
    `• Карта для оплаты: <code>${escapeHtml(card)}</code>\n` +
    `• Уведомления: <code>${escapeHtml(group)}</code>\n\n` +
    `<i>Менять цены, карту, кошелёк W5 и CardXabar удобно прямо внутри Mini App во вкладке «Админ»!</i>`;

  ctx.reply(text, {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [
          { text: '📊 Прибыль', callback_data: 'admin_stats' },
          { text: '💰 Баланс TON', callback_data: 'admin_ton_balance' }
        ],
        [
          { text: '📣 Рассылка', callback_data: 'admin_broadcast' },
          { text: '📋 Ожидающие заказы', callback_data: 'view_pending_orders' }
        ],
        [
          { text: 'Цена за 1 звезду', callback_data: 'edit_star_price' },
          { text: 'Номер карты', callback_data: 'edit_card_number' }
        ],
        [
          { text: 'Premium 3м', callback_data: 'edit_prem_3' },
          { text: 'Premium 6м', callback_data: 'edit_prem_6' },
          { text: 'Premium 12м', callback_data: 'edit_prem_12' }
        ],
        [
          { text: 'Порог TON (W5)', callback_data: 'edit_low_ton' }
        ]
      ]
    }
  });
});

// Статистика прибыли в боте
bot.action('admin_stats', async (ctx) => {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) return ctx.answerCbQuery('Нет доступа');
  await ctx.answerCbQuery();
  const settings = dao.getAllSettings();
  const profitStats = dao.getProfitStats(settings);
  const threshold = Number(settings.low_ton_threshold || 5);
  const walletBalance = await FragmentService.getWalletBalance();
  await ctx.reply(formatProfitReportText(profitStats, walletBalance, threshold), { parse_mode: 'HTML' });
});

// Баланс TON кошелька в боте
bot.action('admin_ton_balance', async (ctx) => {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) return ctx.answerCbQuery('Нет доступа');
  await ctx.answerCbQuery();
  const settings = dao.getAllSettings();
  const threshold = Number(settings.low_ton_threshold || 5);
  const wallet = await FragmentService.getWalletBalance();
  const statusLine = !wallet.success
    ? `⚠️ Ошибка проверки: ${escapeHtml(wallet.error || 'сеть недоступна')}`
    : wallet.balance < threshold
      ? `⚠️ <b>Ниже порога (${threshold} TON)!</b> Пополните кошелёк.`
      : `✅ Баланс в норме (порог: ${threshold} TON)`;
  await ctx.reply(
    `💰 <b>Баланс кошелька Fragment</b>\n\n` +
    `• Остаток: <b>${wallet.success ? wallet.balanceFormatted : '—'}</b>\n` +
    `• Адрес: <code>${escapeHtml(wallet.address || '')}</code>\n` +
    `${statusLine}`,
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[{ text: 'Изменить порог TON', callback_data: 'edit_low_ton' }]]
      }
    }
  );
});

const pendingBotBroadcasts = new Map();

// Запуск рассылки из бота
bot.action('admin_broadcast', async (ctx) => {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) return ctx.answerCbQuery('Нет доступа');
  await ctx.answerCbQuery();
  const bStats = dao.getBroadcastStats();
  adminStates.set(userId, 'awaiting_broadcast_content');
  await ctx.reply(
    `📣 <b>Рассылка пользователям бота</b>\n\n` +
    `В базе: <b>${bStats.total}</b> чел. (доступно для отправки: <b>${bStats.active}</b>)\n\n` +
    `Отправьте следующим сообщением <b>текст</b> или <b>фото с подписью</b> для рассылки (поддерживается HTML-форматирование). Для отмены напишите <code>отмена</code>.`,
    { parse_mode: 'HTML' }
  );
});

bot.action('confirm_broadcast_bot', async (ctx) => {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) return ctx.answerCbQuery('Нет доступа');
  const payload = pendingBotBroadcasts.get(userId);
  if (!payload) return ctx.answerCbQuery('Черновик рассылки не найден или уже отправлен');
  pendingBotBroadcasts.delete(userId);

  await ctx.answerCbQuery('Рассылка запущена...');
  try {
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    const statusMsg = await ctx.reply('⏳ Отправка сообщений пользователям...');
    const result = await runAdminBroadcast(payload);
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      undefined,
      `✅ <b>Рассылка завершена!</b>\n\n` +
      `• Всего в очереди: <b>${result.total}</b>\n` +
      `• Доставлено: <b>${result.sent}</b>\n` +
      `• Заблокировали бота: <b>${result.blocked}</b>\n` +
      `• Прочих ошибок: <b>${result.failed}</b>`,
      { parse_mode: 'HTML' }
    ).catch(() => {});
  } catch (err) {
    await ctx.reply(`❌ Ошибка рассылки: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
  }
});

bot.action('cancel_broadcast_bot', async (ctx) => {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) return ctx.answerCbQuery('Нет доступа');
  pendingBotBroadcasts.delete(userId);
  adminStates.delete(userId);
  await ctx.answerCbQuery('Рассылка отменена');
  await ctx.editMessageText('❌ Рассылка отменена.').catch(() => {});
});

// Обработка кнопок админки
bot.action(/edit_(.+)/, async (ctx) => {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) return ctx.answerCbQuery('Нет доступа');

  const action = ctx.match[1];
  let promptText = '';

  switch (action) {
    case 'star_price':
      adminStates.set(userId, 'set_star_price');
      promptText = 'Введите новую цену за 1 звезду в сумах (например: <code>230</code>):';
      break;
    case 'prem_3':
      adminStates.set(userId, 'set_prem_3');
      promptText = 'Введите цену на Premium 3 месяца в сумах (например: <code>180000</code>):';
      break;
    case 'prem_6':
      adminStates.set(userId, 'set_prem_6');
      promptText = 'Введите цену на Premium 6 месяцев в сумах (например: <code>250000</code>):';
      break;
    case 'prem_12':
      adminStates.set(userId, 'set_prem_12');
      promptText = 'Введите цену на Premium 12 месяцев в сумах (например: <code>410000</code>):';
      break;
    case 'card_number':
      adminStates.set(userId, 'set_card_number');
      promptText = 'Введите новый номер карты (16 цифр):';
      break;
    case 'low_ton':
      adminStates.set(userId, 'set_low_ton_threshold');
      promptText = 'Введите порог уведомления о низком балансе TON (например: <code>5</code> или <code>2.5</code>):';
      break;
    default:
      return ctx.answerCbQuery();
  }

  await ctx.answerCbQuery();
  ctx.reply(promptText, { parse_mode: 'HTML' });
});

// Просмотр ожидающих заказов (безопасный HTML)
bot.action('view_pending_orders', async (ctx) => {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) return ctx.answerCbQuery('Нет доступа');

  const pending = dao.getPendingOrders();
  await ctx.answerCbQuery();

  if (pending.length === 0) {
    return ctx.reply('Нет ожидающих заказов. Все заказы обработаны.');
  }

  for (const order of pending.slice(0, 5)) {
    const desc = formatOrderItemDesc(order.type, order.amount);
    const msg = 
      `<b>Заказ #${escapeHtml(order.id)}</b>\n` +
      `Покупатель: ${escapeHtml(order.buyer_username)} (ID: <code>${order.telegram_id}</code>)\n` +
      `Получатель: <code>${escapeHtml(order.recipient_username)}</code>\n` +
      `Товар: ${escapeHtml(desc)}\n` +
      `Сумма: <code>${formatUzs(order.price_uzs)}</code>\n` +
      `Дата: ${escapeHtml(order.created_at)}`;

    await ctx.reply(msg, {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ Подтвердить', callback_data: `pre_confirm_${order.id}` },
            { text: '❌ Отклонить', callback_data: `pre_reject_${order.id}` }
          ]
        ]
      }
    });
  }
});

// 1. Предварительное подтверждение — ЗАЩИТА ОТ МИСКЛИКА
bot.action(/pre_confirm_(.+)/, async (ctx) => {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) return ctx.answerCbQuery('Нет доступа');

  const orderId = ctx.match[1];
  const order = dao.getOrder(orderId);
  if (!order) return ctx.answerCbQuery('Заказ не найден');
  if (order.status === 'confirmed') return ctx.answerCbQuery('Заказ уже выполнен');

  await ctx.answerCbQuery('⚠️ Защита от мисклика: подтвердите выдачу товара');

  try {
    await ctx.editMessageReplyMarkup({
      inline_keyboard: [
        [
          { text: `⚡ ТОЧНО ВЫДАТЬ (#${orderId})`, callback_data: `real_confirm_${orderId}` }
        ],
        [
          { text: '↩️ Отмена', callback_data: `cancel_action_${orderId}` }
        ]
      ]
    });
  } catch (e) {
    console.warn('Ошибка изменения кнопок подтверждения:', e.message);
  }
});

// 2. Предварительное отклонение — ЗАЩИТА ОТ МИСКЛИКА
bot.action(/pre_reject_(.+)/, async (ctx) => {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) return ctx.answerCbQuery('Нет доступа');

  const orderId = ctx.match[1];
  const order = dao.getOrder(orderId);
  if (!order) return ctx.answerCbQuery('Заказ не найден');

  await ctx.answerCbQuery('⚠️ Защита от мисклика: подтвердите отклонение');

  try {
    await ctx.editMessageReplyMarkup({
      inline_keyboard: [
        [
          { text: `❌ ТОЧНО ОТКЛОНИТЬ (#${orderId})`, callback_data: `real_reject_${orderId}` }
        ],
        [
          { text: '↩️ Отмена', callback_data: `cancel_action_${orderId}` }
        ]
      ]
    });
  } catch (e) {
    console.warn('Ошибка изменения кнопок отклонения:', e.message);
  }
});

// 3. Отмена действия (возврат стандартных кнопок)
bot.action(/cancel_action_(.+)/, async (ctx) => {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) return ctx.answerCbQuery('Нет доступа');

  const orderId = ctx.match[1];
  await ctx.answerCbQuery('Действие отменено');

  try {
    await ctx.editMessageReplyMarkup({
      inline_keyboard: [
        [
          { text: '✅ Подтвердить', callback_data: `pre_confirm_${orderId}` },
          { text: '❌ Отклонить', callback_data: `pre_reject_${orderId}` }
        ]
      ]
    });
  } catch (e) {
    console.warn('Ошибка возврата кнопок:', e.message);
  }
});

// 4. Окончательное подтверждение и вызов Fragment
bot.action(/real_confirm_(.+)/, async (ctx) => {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) return ctx.answerCbQuery('Нет доступа');

  const orderId = ctx.match[1];
  const order = dao.getOrder(orderId);
  if (!order) return ctx.answerCbQuery('Заказ не найден');
  if (order.status === 'confirmed') {
    await ctx.answerCbQuery('Заказ уже подтверждён');
    try {
      await ctx.editMessageReplyMarkup({
        inline_keyboard: [[{ text: '✅ Выполнен', callback_data: `done_${orderId}` }]]
      });
    } catch (e) {}
    return;
  }

  await ctx.answerCbQuery('Заказ подтверждён! Отправка...');
  const adminName = ctx.from.username ? '@' + ctx.from.username : ctx.from.first_name;

  const fulfilled = await fulfillOrder(orderId, {
    confirmedBy: adminName,
    source: 'manual',
    skipGroupNotice: true
  });

  const deliveryRes = fulfilled.fragment || { success: false, error: 'Не выполнен' };
  let fragmentNote = '';
  let replyMarkup;
  let statusLine;

  if (deliveryRes.success) {
    statusLine = `✅ <b>ПОДТВЕРЖДЁН И ВЫДАН</b> (${escapeHtml(adminName)})`;
    fragmentNote = `\n⚡ <b>Fragment:</b> ${escapeHtml(deliveryRes.message)}`;
    if (deliveryRes.txHash) fragmentNote += `\n🔗 <code>${escapeHtml(deliveryRes.txHash)}</code>`;
    replyMarkup = {
      inline_keyboard: [[{ text: '✅ Выполнен', callback_data: `done_${orderId}` }]]
    };
  } else {
    statusLine = `⏳ <b>ОПЛАТА ПОДТВЕРЖДЕНА, ОЖИДАЕТ ВЫДАЧИ</b> (${escapeHtml(adminName)})`;
    fragmentNote = `\n⚠️ <b>Fragment:</b> ${escapeHtml(deliveryRes.error)}`;
    replyMarkup = {
      inline_keyboard: [[
        { text: '🔄 Повторить Fragment', callback_data: `retry_frag_${orderId}` },
        { text: '✅ Выдано вручную', callback_data: `manual_done_${orderId}` }
      ]]
    };
  }

  try {
    const originalText = ctx.callbackQuery.message.text || '';
    await ctx.editMessageText(
      originalText + `\n\n${statusLine}${fragmentNote}`,
      { parse_mode: 'HTML', reply_markup: replyMarkup }
    );
  } catch (e) {
    console.warn('Ошибка обновления сообщения заказа:', e.message);
  }
});

// 4.1 Повторная попытка отправки через Fragment (когда пополнили TON)
bot.action(/retry_frag_(.+)/, async (ctx) => {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) return ctx.answerCbQuery('Нет доступа');

  const orderId = ctx.match[1];
  const order = dao.getOrder(orderId);
  if (!order) return ctx.answerCbQuery('Заказ не найден');
  if (order.status === 'confirmed') {
    await ctx.answerCbQuery('Заказ уже выполнен');
    try {
      await ctx.editMessageReplyMarkup({
        inline_keyboard: [[{ text: '✅ Выполнен', callback_data: `done_${orderId}` }]]
      });
    } catch (e) {}
    return;
  }

  await ctx.answerCbQuery('Пробуем отправить через Fragment...');
  const adminName = ctx.from.username ? '@' + ctx.from.username : ctx.from.first_name;
  const fulfilled = await fulfillOrder(orderId, {
    confirmedBy: adminName,
    source: 'retry',
    skipGroupNotice: true
  });

  const deliveryRes = fulfilled.fragment || { success: false, error: 'Ошибка отправки' };
  if (deliveryRes.success) {
    try {
      const originalText = ctx.callbackQuery.message.text || '';
      await ctx.editMessageText(
        originalText + `\n\n✅ <b>ВЫДАН ЧЕРЕЗ FRAGMENT</b> (${escapeHtml(adminName)})\n⚡ ${escapeHtml(deliveryRes.message)}` +
        (deliveryRes.txHash ? `\n🔗 <code>${escapeHtml(deliveryRes.txHash)}</code>` : ''),
        {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: '✅ Выполнен', callback_data: `done_${orderId}` }]] }
        }
      );
    } catch (e) {}
  } else {
    try {
      await ctx.reply(`⚠️ Заказ <b>#${escapeHtml(orderId)}</b> пока не отправлен: ${escapeHtml(deliveryRes.error)}`, { parse_mode: 'HTML' });
    } catch (e) {}
  }
});

// 4.2 Отметка ручной выдачи (если админ выдал сам через fragment.com / Telegram)
bot.action(/manual_done_(.+)/, async (ctx) => {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) return ctx.answerCbQuery('Нет доступа');

  const orderId = ctx.match[1];
  const adminName = ctx.from.username ? '@' + ctx.from.username : ctx.from.first_name;
  const doneRes = await completeOrderManually(orderId);

  if (!doneRes.ok) {
    return ctx.answerCbQuery(doneRes.reason === 'already_confirmed' ? 'Уже выполнен' : 'Заказ не найден');
  }

  await ctx.answerCbQuery('Отмечено как выданное!');
  try {
    const originalText = ctx.callbackQuery.message.text || '';
    await ctx.editMessageText(
      originalText + `\n\n✅ <b>ВЫДАНО ВРУЧНУЮ</b> (${escapeHtml(adminName)})`,
      {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '✅ Выполнен', callback_data: `done_${orderId}` }]] }
      }
    );
  } catch (e) {}
});

// 5. Окончательное отклонение
bot.action(/real_reject_(.+)/, async (ctx) => {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) return ctx.answerCbQuery('Нет доступа');

  const orderId = ctx.match[1];
  const order = dao.getOrder(orderId);
  if (!order) return ctx.answerCbQuery('Заказ не найден');

  dao.updateOrderStatus(orderId, 'rejected');
  await ctx.answerCbQuery('Заказ отклонён');

  const adminName = ctx.from.username ? '@' + ctx.from.username : ctx.from.first_name;

  try {
    const originalText = ctx.callbackQuery.message.text || '';
    await ctx.editMessageText(
      originalText + `\n\n❌ <b>ОТКЛОНЁН</b> (${escapeHtml(adminName)})`,
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '❌ Отклонён', callback_data: `done_${orderId}` }]
          ]
        }
      }
    );
  } catch (e) {
    console.warn('Ошибка обновления сообщения отклонения:', e.message);
  }

  const clientMsg = 
    `<b>Заказ #${escapeHtml(order.id)} отклонён</b>\n\n` +
    `Перевод не был обнаружен или произошла ошибка.\n` +
    `Если вы уже совершили оплату, свяжитесь с поддержкой.`;

  try {
    await bot.telegram.sendMessage(order.telegram_id, clientMsg, { parse_mode: 'HTML' });
  } catch (e) {
    console.warn('Не удалось уведомить клиента:', e.message);
  }
});

// Заглушка для нажатия на выполненный заказ
bot.action(/done_(.+)/, async (ctx) => {
  await ctx.answerCbQuery('Этот заказ уже закрыт.');
});

// Подтверждение / отклонение пополнения баланса Paynet из Telegram
bot.action(/topup_confirm_(.+)/, async (ctx) => {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) return ctx.answerCbQuery('Нет доступа');

  const topupId = ctx.match[1];
  const topup = dao.getPaynetTopup(topupId);
  if (!topup) return ctx.answerCbQuery('Заявка не найдена');
  if (topup.status === 'confirmed') {
    await ctx.answerCbQuery('Уже зачислено');
    return;
  }

  const adminName = ctx.from.username ? '@' + ctx.from.username : ctx.from.first_name;
  const res = await confirmAndCreditPaynetTopup(topupId, {
    creditedUzs: topup.expected_card_uzs,
    confirmedBy: adminName,
    source: 'manual',
    skipGroupNotice: true
  });

  await ctx.answerCbQuery('Баланс пополнен!');
  try {
    const originalText = ctx.callbackQuery.message.text || '';
    await ctx.editMessageText(
      originalText + `\n\n✅ <b>ЗАЧИСЛЕНО +${formatUzs(res.creditedUzs)}</b> (${escapeHtml(adminName)})`,
      {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '✅ Зачислено', callback_data: `done_${topupId}` }]] }
      }
    );
  } catch (e) {}
});

bot.action(/topup_reject_(.+)/, async (ctx) => {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) return ctx.answerCbQuery('Нет доступа');

  const topupId = ctx.match[1];
  const topup = dao.getPaynetTopup(topupId);
  if (!topup) return ctx.answerCbQuery('Заявка не найдена');
  if (topup.status === 'confirmed') return ctx.answerCbQuery('Уже зачислено, отменить нельзя');

  dao.updatePaynetTopupStatus(topupId, 'rejected');
  await ctx.answerCbQuery('Отклонено');

  const adminName = ctx.from.username ? '@' + ctx.from.username : ctx.from.first_name;
  try {
    const originalText = ctx.callbackQuery.message.text || '';
    await ctx.editMessageText(
      originalText + `\n\n❌ <b>ОТКЛОНЕНО</b> (${escapeHtml(adminName)})`,
      {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '❌ Отклонено', callback_data: `done_${topupId}` }]] }
      }
    );
  } catch (e) {}

  try {
    await bot.telegram.sendMessage(
      topup.telegram_id,
      `❌ <b>Заявка Paynet #${escapeHtml(topup.id)} отклонена</b>\n\nЗачисление не обнаружено. Если вы уже внесли наличные, свяжитесь с поддержкой.`,
      { parse_mode: 'HTML' }
    );
  } catch (e) {}
});

// Обратная совместимость для старых кнопок
bot.action(/confirm_(.+)/, async (ctx) => {
  const orderId = ctx.match[1];
  ctx.match[1] = orderId;
  return bot.handleUpdate({ ...ctx.update, callback_query: { ...ctx.callbackQuery, data: `pre_confirm_${orderId}` } });
});

bot.action(/reject_(.+)/, async (ctx) => {
  const orderId = ctx.match[1];
  ctx.match[1] = orderId;
  return bot.handleUpdate({ ...ctx.update, callback_query: { ...ctx.callbackQuery, data: `pre_reject_${orderId}` } });
});

// Обработка фото для рассылки админом
bot.on('photo', async (ctx, next) => {
  const userId = ctx.from.id;
  const state = adminStates.get(userId);
  if (state !== 'awaiting_broadcast_content' || !isAdmin(userId)) return next();

  adminStates.delete(userId);
  const photos = ctx.message.photo || [];
  const bestPhoto = photos[photos.length - 1];
  const caption = (ctx.message.caption || '').trim();
  const bStats = dao.getBroadcastStats();

  pendingBotBroadcasts.set(userId, {
    text: caption,
    photoFileId: bestPhoto?.file_id || null,
    includeOpenButton: true
  });

  await ctx.reply(
    `📣 <b>Предпросмотр рассылки с фото</b>\n` +
    `Получателей: <b>${bStats.active}</b> чел.\n\n` +
    `${caption ? escapeHtml(caption) : '<i>(без подписи)</i>'}`,
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [{ text: `✅ Отправить (${bStats.active} чел.)`, callback_data: 'confirm_broadcast_bot' }],
          [{ text: '❌ Отмена', callback_data: 'cancel_broadcast_bot' }]
        ]
      }
    }
  );
});

// Ввод текстовых данных админом
bot.on('text', async (ctx, next) => {
  const userId = ctx.from.id;
  const state = adminStates.get(userId);

  if (!state || !isAdmin(userId)) return next();

  const text = ctx.message.text.trim();
  adminStates.delete(userId);

  if (state === 'awaiting_broadcast_content') {
    if (/^отмена$/i.test(text)) {
      pendingBotBroadcasts.delete(userId);
      return ctx.reply('❌ Рассылка отменена.');
    }
    const bStats = dao.getBroadcastStats();
    pendingBotBroadcasts.set(userId, {
      text,
      photoFileId: null,
      includeOpenButton: true
    });
    return ctx.reply(
      `📣 <b>Предпросмотр рассылки</b>\n` +
      `Получателей: <b>${bStats.active}</b> чел.\n\n` +
      `${escapeHtml(text)}`,
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: `✅ Отправить (${bStats.active} чел.)`, callback_data: 'confirm_broadcast_bot' }],
            [{ text: '❌ Отмена', callback_data: 'cancel_broadcast_bot' }]
          ]
        }
      }
    );
  }

  switch (state) {
    case 'set_star_price': {
      const num = parseInt(text.replace(/\s+/g, ''), 10);
      if (isNaN(num) || num <= 0) return ctx.reply('Введите положительное число.');
      dao.setSetting('star_price_uzs', String(num));
      return ctx.reply(`Цена за 1 звезду сохранена: <b>${num} сум</b>`, { parse_mode: 'HTML' });
    }
    case 'set_prem_3': {
      const num = parseInt(text.replace(/\s+/g, ''), 10);
      if (isNaN(num) || num <= 0) return ctx.reply('Введите число.');
      dao.setSetting('premium_3_uzs', String(num));
      return ctx.reply(`Цена на Premium 3 мес: <b>${formatUzs(num)}</b>`, { parse_mode: 'HTML' });
    }
    case 'set_prem_6': {
      const num = parseInt(text.replace(/\s+/g, ''), 10);
      if (isNaN(num) || num <= 0) return ctx.reply('Введите число.');
      dao.setSetting('premium_6_uzs', String(num));
      return ctx.reply(`Цена на Premium 6 мес: <b>${formatUzs(num)}</b>`, { parse_mode: 'HTML' });
    }
    case 'set_prem_12': {
      const num = parseInt(text.replace(/\s+/g, ''), 10);
      if (isNaN(num) || num <= 0) return ctx.reply('Введите число.');
      dao.setSetting('premium_12_uzs', String(num));
      return ctx.reply(`Цена на Premium 12 мес: <b>${formatUzs(num)}</b>`, { parse_mode: 'HTML' });
    }
    case 'set_card_number': {
      const clean = text.replace(/[^0-9]/g, '');
      if (clean.length < 12) return ctx.reply('Номер карты должен содержать от 16 цифр.');
      dao.setSetting('card_number', clean);
      return ctx.reply(`Новый номер карты сохранён: <code>${clean}</code>`, { parse_mode: 'HTML' });
    }
    case 'set_low_ton_threshold': {
      const val = parseFloat(text.replace(',', '.'));
      if (isNaN(val) || val < 0.5) return ctx.reply('Введите число не меньше 0.5 (например: 5).');
      dao.setSetting('low_ton_threshold', String(val));
      dao.setSetting('last_low_ton_alert_at', '0');
      return ctx.reply(`Порог уведомления о низком TON сохранён: <b>${val} TON</b>`, { parse_mode: 'HTML' });
    }
  }

  next();
});

// SPA fallback
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'frontend', 'index.html'));
});

// ===== Helper: Запуск туннеля (Cloudflare без экранов подтверждения) =====
function startCloudflareTunnel() {
  return new Promise((resolve) => {
    const cfBin = path.join(__dirname, 'cloudflared.exe');
    if (!fs.existsSync(cfBin)) {
      return resolve(null);
    }

    console.log('🌐 Запуск Cloudflare HTTPS-туннеля (без промежуточных окон)...');
    const cf = spawn(cfBin, ['tunnel', '--url', `http://127.0.0.1:${PORT}`], {
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let resolved = false;

    function handleData(chunk) {
      const text = chunk.toString();
      const match = text.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
      if (match && !resolved) {
        resolved = true;
        console.log('✨ Чистый Cloudflare-туннель активен:', match[0]);
        resolve({ url: match[0], process: cf });
      }
    }

    cf.stdout.on('data', handleData);
    cf.stderr.on('data', handleData);

    cf.on('error', (err) => {
      console.warn('⚠️ Ошибка запуска Cloudflare:', err.message);
      if (!resolved) {
        resolved = true;
        resolve(null);
      }
    });

    setTimeout(() => {
      if (!resolved) {
        console.warn('⚠️ Таймаут ожидания Cloudflare');
        resolved = true;
        resolve(null);
      }
    }, 25000);
  });
}

function startPinggyTunnel() {
  return new Promise((resolve) => {
    console.log('🌐 Запуск резервного Pinggy HTTPS-туннеля...');
    const py = spawn('python', ['-u', path.join(__dirname, 'tunnel.py'), String(PORT)], {
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let resolved = false;

    py.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      const match = text.match(/TUNNEL_READY=(https:\/\/[^\s]+)/);
      if (match && !resolved) {
        resolved = true;
        resolve({ url: match[1], process: py });
      }
    });

    py.stderr.on('data', (chunk) => {
      console.warn('Tunnel log:', chunk.toString().trim());
    });

    py.on('error', (err) => {
      console.warn('⚠️ Ошибка запуска туннеля:', err.message);
      if (!resolved) {
        resolved = true;
        resolve({ url: null, process: null });
      }
    });

    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve({ url: null, process: py });
      }
    }, 15000);
  });
}

async function startTunnelProcess() {
  const cf = await startCloudflareTunnel();
  if (cf && cf.url) return cf;
  return await startPinggyTunnel();
}

// ===== Запуск =====
let tunnelProc = null;
let tonMonitorTimer = null;

async function launchTelegramBotWithRetry(maxAttempts = 6) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const botInfo = await bot.telegram.getMe();
      bot.botInfo = botInfo;
      console.log(`🤖 Бот авторизован: @${botInfo.username}`);

      if (WEBAPP_URL && WEBAPP_URL.startsWith('https://')) {
        try {
          await bot.telegram.setChatMenuButton({
            menuButton: {
              type: 'web_app',
              text: '⭐ AbekStars',
              web_app: { url: WEBAPP_URL }
            }
          });
          console.log('🔘 Кнопка меню в Telegram настроена на:', WEBAPP_URL);
        } catch (menuErr) {
          console.warn('⚠️ Ошибка настройки Menu Button:', menuErr.message);
        }
      }

      bot.launch();
      console.log('✅ Бот слушает сообщения!');
      console.log(`\n🎉 Всё готово! Бот: https://t.me/${botInfo.username}\n`);
      return botInfo;
    } catch (err) {
      console.warn(`⚠️ Попытка запуска Telegram-бота ${attempt}/${maxAttempts} не удалась:`, err.message);
      if (attempt < maxAttempts) {
        await new Promise(r => setTimeout(r, 3500));
      }
    }
  }
  console.error('❌ Не удалось запустить polling Telegram-бота после нескольких попыток (веб-сервер продолжает работу).');
  return null;
}

async function start() {
  try {
    await initDatabase();
    console.log('💾 База данных готова');

    await new Promise((resolve) => app.listen(PORT, resolve));
    console.log(`🚀 Сервер запущен на порту ${PORT}`);

    if (WEBAPP_URL && WEBAPP_URL.startsWith('https://')) {
      console.log(`🌐 Использован постоянный домен: ${WEBAPP_URL}`);
    } else {
      const tunnel = await startTunnelProcess();
      if (tunnel && tunnel.url) {
        WEBAPP_URL = tunnel.url;
        tunnelProc = tunnel.process;
        console.log(`✨ HTTPS-туннель активен: ${WEBAPP_URL}`);
      } else {
        WEBAPP_URL = `http://localhost:${PORT}`;
      }
    }

    // Запускаем облачный слушатель @CardXabarBot (если авторизован)
    CardXabarService.init(handleCardXabarPayment).catch(err => {
      console.warn('⚠️ Ошибка запуска CardXabar:', err.message);
    });

    // Запуск Telegram-бота с автоповтором без блокировки или падения сервера
    await launchTelegramBotWithRetry(6);

    // Мониторинг остатка TON на кошельке Fragment (при старте и каждые 10 минут)
    setTimeout(() => {
      checkLowTonBalanceAndNotify().catch(() => {});
    }, 15000);
    tonMonitorTimer = setInterval(() => {
      checkLowTonBalanceAndNotify().catch(() => {});
    }, 10 * 60 * 1000);

  } catch (err) {
    console.error('❌ Ошибка запуска:', err);
    process.exit(1);
  }
}

async function shutdown() {
  console.log('\nОстановка сервисов...');
  if (tonMonitorTimer) clearInterval(tonMonitorTimer);
  await CardXabarService.stopListenerOnly();
  if (tunnelProc) tunnelProc.kill();
  bot.stop();
  process.exit(0);
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

start();
