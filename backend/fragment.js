/**
 * AbekStars — Direct Fragment Automation Engine
 * Автоматизированный шлюз покупки Telegram Stars и Telegram Premium
 * Через api.fragment-api.space и W5 (V5R1) кошелёк TON
 */

const { dao } = require('./database');
const { mnemonicNew, mnemonicToPrivateKey } = require('@ton/crypto');
const { WalletContractV5R1 } = require('@ton/ton');

const FRAGMENT_API_URL = 'https://api.fragment-api.space/api/v1';

/**
 * Вычисляет адрес кошелька TON стандарта W5 (V5R1) из seed-фразы на 12/24 слова.
 */
async function deriveW5AddressFromMnemonic(mnemonics) {
  const clean = String(mnemonics || '').trim();
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length < 12) return '';
  const keyPair = await mnemonicToPrivateKey(words);
  const wallet = WalletContractV5R1.create({ workchain: 0, publicKey: keyPair.publicKey });
  return wallet.address.toString({ bounceable: false, urlSafe: true });
}

const FragmentService = {
  deriveW5AddressFromMnemonic,

  /**
   * Сгенерировать чистую валидную TON seed-фразу на 24 слова и сразу вычислить её W5-адрес.
   */
  async generateNewWallet() {
    const words = await mnemonicNew(24);
    const mnemonics = words.join(' ');
    let address = '';
    try {
      address = await deriveW5AddressFromMnemonic(mnemonics);
    } catch (e) {}
    return {
      success: true,
      mnemonics,
      address,
      count: words.length
    };
  },

  /**
   * Получить текущие настройки интеграции с Fragment.
   */
  getConfig() {
    const settings = dao.getAllSettings();
    const mnemonics = (process.env.TON_MNEMONIC || process.env.FRAGMENT_MNEMONICS || settings.fragment_mnemonics || '').trim();
    const wordsCount = mnemonics ? mnemonics.split(/\s+/).filter(Boolean).length : 0;
    return {
      enabled: settings.fragment_enabled !== 'false',
      phone: settings.fragment_phone || '',
      mnemonics,
      walletAddress: (settings.fragment_wallet_address || '').trim(),
      hasSeed: wordsCount >= 12,
      provider: 'direct_ton'
    };
  },

  /**
   * Определяет актуальный W5-адрес кошелька: сначала из seed-фразы, иначе из сохранённого адреса.
   */
  async resolveWalletAddress() {
    const config = this.getConfig();
    if (config.hasSeed) {
      try {
        const derived = await deriveW5AddressFromMnemonic(config.mnemonics);
        if (derived) {
          if (derived !== config.walletAddress) {
            dao.setSetting('fragment_wallet_address', derived);
          }
          return derived;
        }
      } catch (e) {}
    }
    return config.walletAddress || '';
  },

  /**
   * Проверить актуальный баланс TON кошелька W5.
   */
  async getWalletBalance() {
    const walletAddress = await this.resolveWalletAddress();
    if (!walletAddress) {
      return {
        success: false,
        balance: 0,
        address: '',
        error: 'Кошелёк W5 не настроен — сгенерируйте или вставьте 24 слова в Админке'
      };
    }
    try {
      const res = await fetch(`https://toncenter.com/api/v2/getAddressInformation?address=${encodeURIComponent(walletAddress)}`, {
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      const data = await res.json();
      if (data && data.ok && data.result) {
        const rawBalance = Number(data.result.balance || 0);
        const tonBalance = rawBalance / 1e9;
        return {
          success: true,
          balance: tonBalance,
          balanceFormatted: tonBalance.toFixed(3) + ' TON',
          address: walletAddress
        };
      }
      return { success: false, balance: 0, address: walletAddress, error: 'Ошибка получения баланса' };
    } catch (e) {
      return { success: false, balance: 0, address: walletAddress, error: e.message };
    }
  },

  /**
   * Автоматическая отправка Stars или Premium через Fragment.
   */
  async dispatchOrder(order) {
    const config = this.getConfig();

    const cleanUsername = String(order.recipient_username || '').replace(/^@/, '').trim();
    if (!cleanUsername) {
      return { success: false, error: 'Не указан username получателя', manualRequired: true };
    }

    if (!config.enabled) {
      return {
        success: true,
        mode: 'manual',
        message: 'Автовыдача Fragment выключена (ручная выдача)',
        manualRequired: true
      };
    }

    if (!config.hasSeed) {
      return {
        success: false,
        error: 'Не настроена seed-фраза TON-кошелька W5 для автовыдачи',
        manualRequired: true
      };
    }

    const seedBase64 = Buffer.from(config.mnemonics).toString('base64');
    const targetUsername = '@' + cleanUsername;

    console.log(`⚡ [Fragment Order] Отправка заказа #${order.id} на ${targetUsername} (${order.type}: ${order.amount})...`);

    try {
      const endpoint = order.type === 'stars' ? '/stars/buy' : '/premium/buy';
      const bodyData = order.type === 'stars'
        ? {
            username: targetUsername,
            amount: Number(order.amount),
            seed: seedBase64,
            payment_method: 'ton'
          }
        : {
            username: targetUsername,
            duration: Number(order.amount),
            seed: seedBase64,
            payment_method: 'ton'
          };

      const response = await fetch(`${FRAGMENT_API_URL}${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        },
        body: JSON.stringify(bodyData)
      });

      const data = await response.json().catch(() => ({}));

      if (response.ok && data.success) {
        let orderData = data.data || {};
        let txHash = orderData.tx_hash || orderData.request_id || `frag_${Date.now()}`;

        if (orderData.status === 'queued' || orderData.status === 'processing') {
          if (orderData.request_id) {
            console.log(`⏳ [Fragment Queue] Заказ в очереди #${orderData.request_id}, ожидаем...`);
            for (let i = 0; i < 4; i++) {
              await new Promise(r => setTimeout(r, 2000));
              try {
                const qRes = await fetch(`${FRAGMENT_API_URL}/queue/${orderData.request_id}`, {
                  headers: { 'User-Agent': 'Mozilla/5.0' }
                });
                const qData = await qRes.json();
                if (qData && qData.success && qData.data) {
                  if (qData.data.status === 'completed') {
                    orderData = qData.data;
                    txHash = orderData.tx_hash || txHash;
                    break;
                  }
                  if (qData.data.status === 'failed') {
                    throw new Error(qData.data.error || 'Ошибка в очереди Fragment');
                  }
                }
              } catch (qErr) {
                console.warn('Queue check error:', qErr.message);
              }
            }
          }
        }

        const tonSpent = Number(
          orderData.amount_ton ?? orderData.ton_amount ?? orderData.price_ton ?? orderData.ton ?? 0
        ) || 0;

        console.log(`✅ [Fragment Order] Заказ #${order.id} успешно доставлен на ${targetUsername}!`);
        return {
          success: true,
          mode: 'fragment_api',
          txHash,
          tonSpent,
          message: `Успешно отправлено: ${order.type === 'stars' ? order.amount + ' Stars' : order.amount + ' мес. Premium'} на ${targetUsername}`,
          deliveredAt: new Date().toISOString()
        };
      }

      if (response.status === 402 || (data.error && data.error.error_code === 'INSUFFICIENT_WALLET_BALANCE')) {
        const errorMsg = data.error?.message || 'На кошельке недостаточно TON для автовыдачи (пополните W5 кошелёк).';
        console.warn(`⚠️ [Fragment Balance] ${errorMsg}`);
        return {
          success: false,
          error: `${errorMsg} Заказ сохранён, требуется пополнение кошелька или ручная выдача.`,
          manualRequired: true
        };
      }

      let errMsg = '';
      if (data.error) {
        errMsg = data.error.message || data.error.error_code || JSON.stringify(data.error);
        if (data.error.details && Array.isArray(data.error.details)) {
          errMsg += ' (' + data.error.details.map(d => `${d.field}: ${d.message}`).join(', ') + ')';
        }
      } else {
        errMsg = `Ошибка сервера Fragment (${response.status})`;
      }

      console.error(`❌ [Fragment Order] Ошибка отправки заказа #${order.id}:`, errMsg);
      return {
        success: false,
        error: errMsg,
        manualRequired: true
      };
    } catch (err) {
      console.error('❌ [Fragment Order] Исключение:', err.message);
      return {
        success: false,
        error: `Сетевая ошибка Fragment: ${err.message}`,
        manualRequired: true
      };
    }
  }
};

module.exports = { FragmentService, deriveW5AddressFromMnemonic };
