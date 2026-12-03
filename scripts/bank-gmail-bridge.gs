/**
 * Optional bridge for the EXISTING Gmail account. Install manually in Apps Script.
 * Configure MANYMI_TARGETS in Script Properties, never in this source file.
 * See docs/bank-payments.md. Does not forward, delete, archive or mark mail as read.
 */
function importManymiBankPayments() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const properties = PropertiesService.getScriptProperties();
    const targets = JSON.parse(properties.getProperty('MANYMI_TARGETS') || '[]');
    if (!targets.length || targets.some(function (target) {
      return !/^https:\/\/app\.manymi\.cz\/api\/bank\/inbound\/[^/]+$/.test(target.endpoint) || !target.apiKey;
    })) throw new Error('Configure MANYMI_TARGETS with company endpoints and API keys.');
    const query = properties.getProperty('BANK_QUERY') || 'from:ceskasporitelna@csas.cz subject:"Přišla platba" newer_than:14d';
    const errors = [];
    // Paging avoids silently ignoring mailboxes with more than 100 matching threads.
    for (let offset = 0; ; offset += 100) {
      const threads = GmailApp.search(query, offset, 100);
      threads.forEach(function (thread) {
        thread.getMessages().forEach(function (message) {
          const id = message.getId();
          if (properties.getProperty('done_' + id)) return;
          if (!/^Přišla platba(?:\s|$)/i.test(message.getSubject().trim())) return;
          if (!/^(?:[^<>\r\n]*<)?ceskasporitelna@csas\.cz>?$/i.test(message.getFrom().trim())) return;
          // Trust Gmail's receiver authentication result, not a sender-supplied From alone.
          const authentication = message.getHeader('Authentication-Results');
          if (!/^\s*mx\.google\.com;/i.test(authentication) ||
              !/dmarc=pass\b[^;]*header\.from=csas\.cz(?=\s|;|$)/i.test(authentication)) {
            errors.push(id + ': Gmail DMARC verification failed');
            return;
          }
          try {
            let delivered = false;
            let allUnknown = true;
            const payload = JSON.stringify({
              from: message.getFrom(), subject: message.getSubject(),
              text: message.getPlainBody(), messageId: message.getHeader('Message-ID') || id,
            });
            for (const target of targets) {
              const response = UrlFetchApp.fetch(target.endpoint, {
                method: 'post', contentType: 'application/json', payload: payload,
                headers: { Authorization: 'Bearer ' + target.apiKey },
                muteHttpExceptions: true, followRedirects: false,
              });
              const status = response.getResponseCode();
              if (status === 200 || status === 201) { delivered = true; break; }
              // The credited account can belong to another configured company.
              if (status === 404 && JSON.parse(response.getContentText()).code === "bank_account_not_owned") continue;
              allUnknown = false;
              if (status !== 422) throw new Error('Manymi HTTP ' + status);
            }
            if (!delivered && !allUnknown) {
              // Only explicit not-our-account responses are safe to checkpoint.
              throw new Error('No company accepted the notification format');
            }
            properties.setProperty('done_' + id, String(Date.now()));
          } catch (error) {
            errors.push(id + ': ' + error.message);
          }
        });
      });
      if (threads.length < 100) break;
    }
    // Keep checkpoints inside Script Properties quotas. Server deduplication remains permanent.
    const cutoff = Date.now() - 21 * 24 * 60 * 60 * 1000;
    const saved = properties.getProperties();
    Object.keys(saved).forEach(function (key) {
      if (key.indexOf('done_') === 0 && Number(saved[key]) < cutoff) properties.deleteProperty(key);
    });
    if (errors.length) throw new Error(errors.join('\n'));
  } finally {
    lock.releaseLock();
  }
}
