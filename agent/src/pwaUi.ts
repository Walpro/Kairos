export const PWA_APP_JS = `export function initKairosPwa() {
  'use strict';

  var activeTab = 'chat';
  var isAuthenticated = false;
  var csrfToken = '';
  var selectedFile = null;
  var currentBriefingRunId = null;
  var shareTargetPending = false;

  var TABS = ['chat', 'dropzone', 'briefing', 'timeline', 'settings'];

  function byId(id) { return document.getElementById(id); }

  function clearEl(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function setBanner(id, message, kind) {
    var node = byId(id);
    if (!node) return;
    if (!message) {
      node.className = 'banner hidden';
      node.textContent = '';
      return;
    }
    var cls = 'banner';
    if (kind === 'ok') cls += ' banner-ok';
    else if (kind === 'warn') cls += ' banner-warn';
    else if (kind === 'err') cls += ' banner-err';
    node.className = cls;
    node.textContent = message;
  }

  function apiFetch(url, options) {
    var opts = options || {};
    var headers = Object.assign({}, opts.headers || {});
    var body = opts.body;
    var isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
    if (body !== undefined && !isFormData && typeof body !== 'string') {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    if (opts.method && opts.method !== 'GET' && opts.method !== 'HEAD' && csrfToken) {
      headers['X-Kairos-Csrf'] = csrfToken;
    }
    return fetch(url, {
      method: opts.method || 'GET',
      headers: headers,
      body: body,
      credentials: 'same-origin'
    }).then(function (res) {
      if (res.status === 401) {
        window.dispatchEvent(new CustomEvent('kairos:unauthorized'));
      }
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { ok: res.ok, status: res.status, data: data };
      });
    });
  }

  function updatePendingBadge(count) {
    var badge = byId('pending-count-badge');
    if (!badge) return;
    var n = Number(count || 0);
    badge.textContent = String(n);
    if (n > 0) {
      badge.className = 'pill pill-warn';
    } else {
      badge.className = 'pill hidden';
    }
  }

  function switchTab(tabName) {
    var next = TABS.indexOf(tabName) >= 0 ? tabName : 'chat';
    activeTab = next;
    TABS.forEach(function (t) {
      var btn = document.querySelector('#pwa-tabbar button[data-tab="' + t + '"]');
      var panel = byId('tab-panel-' + t);
      if (btn) {
        btn.classList.toggle('tab-active', t === next);
        btn.setAttribute('aria-selected', t === next ? 'true' : 'false');
      }
      if (panel) {
        panel.classList.toggle('hidden', t !== next);
      }
    });
    if (isAuthenticated) {
      refreshActiveTab();
    }
  }

  function refreshActiveTab() {
    if (!isAuthenticated) return;
    if (activeTab === 'chat') loadChatHistory();
    else if (activeTab === 'dropzone') loadPendingActions();
    else if (activeTab === 'briefing') loadBriefing();
    else if (activeTab === 'timeline') loadLedger();
  }

  function clearPrivateDom() {
    ['chat-messages', 'pending-list', 'resolved-list', 'briefing-content', 'briefing-agenda-list', 'ledger-list', 'timeline-inbox-list', 'timeline-reminders-list', 'timeline-telemetry'].forEach(function (id) {
      clearEl(byId(id));
    });
    var briefingMeta = byId('briefing-meta-line');
    if (briefingMeta) briefingMeta.textContent = '';
    var shortcutBox = byId('shortcut-curl-box');
    if (shortcutBox) shortcutBox.textContent = '';
    var upBtn = byId('briefing-up-btn');
    var downBtn = byId('briefing-down-btn');
    if (upBtn) upBtn.disabled = true;
    if (downBtn) downBtn.disabled = true;
    selectedFile = null;
    currentBriefingRunId = null;
    shareTargetPending = false;
    var fileLabel = byId('dropzone-file-label');
    if (fileLabel) fileLabel.textContent = 'No file selected';
    var fileInput = byId('dropzone-file-input');
    if (fileInput) fileInput.value = '';
    var dzText = byId('dropzone-text-input');
    if (dzText) dzText.value = '';
    var chatInput = byId('chat-input');
    if (chatInput) chatInput.value = '';
    updatePendingBadge(0);
    setBanner('chat-banner', '', '');
    setBanner('dropzone-banner', '', '');
    setBanner('briefing-banner', '', '');
    setBanner('timeline-banner', '', '');
  }

  function renderReceiptsList(container, receipts) {
    if (!Array.isArray(receipts) || receipts.length === 0) return;
    var box = el('div', 'receipt-box');
    box.appendChild(el('div', 'receipt-title', 'Verified Actions'));
    receipts.forEach(function (r) {
      box.appendChild(el('div', 'receipt-item', r));
    });
    container.appendChild(box);
  }

  function renderChatMessages(messages) {
    var box = byId('chat-messages');
    clearEl(box);
    if (!Array.isArray(messages) || messages.length === 0) {
      box.appendChild(el('p', 'muted small', 'Start a conversation — Kairos shares the same vault, reminders, and action_ledger across PWA, Telegram, and Desktop MCP.'));
      return;
    }
    messages.forEach(function (msg) {
      var isUser = msg.role === 'user';
      var bubble = el('div', isUser ? 'chat-bubble chat-user' : 'chat-bubble chat-model');
      bubble.appendChild(el('div', 'chat-role', isUser ? 'You' : 'Kairos'));
      bubble.appendChild(el('div', 'chat-text', msg.text || (msg.receipts && msg.receipts.length > 0 ? 'Done.' : '')));
      if (!isUser) {
        renderReceiptsList(bubble, msg.receipts);
      }
      box.appendChild(bubble);
    });
    box.scrollTop = box.scrollHeight;
  }

  function appendChatBubble(role, text, receipts) {
    var box = byId('chat-messages');
    if (!box) return;
    var emptyHint = box.querySelector('p.muted');
    if (emptyHint) clearEl(box);
    var isUser = role === 'user';
    var bubble = el('div', isUser ? 'chat-bubble chat-user' : 'chat-bubble chat-model');
    bubble.appendChild(el('div', 'chat-role', isUser ? 'You' : 'Kairos'));
    bubble.appendChild(el('div', 'chat-text', text));
    if (!isUser) renderReceiptsList(bubble, receipts);
    box.appendChild(bubble);
    box.scrollTop = box.scrollHeight;
  }

  function loadChatHistory() {
    return apiFetch('/api/chat/history?limit=40').then(function (res) {
      if (!res.ok) {
        setBanner('chat-banner', (res.data && res.data.error) || 'Failed loading chat history.', 'err');
        return;
      }
      setBanner('chat-banner', '', '');
      renderChatMessages(res.data.messages || []);
    });
  }

  function renderPendingCard(item, isResolved) {
    var card = el('div', isResolved ? 'pending-card pending-resolved' : 'pending-card');
    var head = el('div', 'card-head');
    var titleText = (item.kind === 'user_profile' ? 'USER.md Proposal #' : 'Dropzone #') + item.id + ' (' + item.sourceKind + ')';
    head.appendChild(el('strong', '', titleText));
    var badgeText = isResolved ? (item.status + (item.resolution ? ': ' + item.resolution : '')) : 'pending';
    head.appendChild(el('span', isResolved ? 'pill' : 'pill pill-warn', badgeText));
    card.appendChild(head);

    if (item.fallbackNotice) {
      card.appendChild(el('div', 'muted small', item.fallbackNotice));
    }

    var body = el('pre', 'card-pre', item.cardText || '');
    card.appendChild(body);

    if (!isResolved) {
      var actions = el('div', 'inline-actions');
      if (item.kind === 'user_profile') {
        var saveProfileBtn = el('button', 'btn btn-primary btn-xs', 'Save to USER.md');
        saveProfileBtn.type = 'button';
        saveProfileBtn.addEventListener('click', function () {
          decidePendingAction(item.id, 'save', actions);
        });
        actions.appendChild(saveProfileBtn);
      } else {
        var saveAllBtn = el('button', 'btn btn-primary btn-xs', 'Save All');
        saveAllBtn.type = 'button';
        saveAllBtn.addEventListener('click', function () {
          decidePendingAction(item.id, 'save_all', actions);
        });
        actions.appendChild(saveAllBtn);

        var inboxBtn = el('button', 'btn btn-secondary btn-xs', 'Inbox Only');
        inboxBtn.type = 'button';
        inboxBtn.addEventListener('click', function () {
          decidePendingAction(item.id, 'inbox_only', actions);
        });
        actions.appendChild(inboxBtn);
      }

      var ignoreBtn = el('button', 'btn btn-danger-ghost btn-xs', 'Ignore');
      ignoreBtn.type = 'button';
      ignoreBtn.addEventListener('click', function () {
        decidePendingAction(item.id, 'ignore', actions);
      });
      actions.appendChild(ignoreBtn);
      card.appendChild(actions);
    }

    return card;
  }

  function decidePendingAction(id, decision, actionsRow) {
    if (actionsRow) {
      Array.prototype.forEach.call(actionsRow.querySelectorAll('button'), function (b) {
        b.disabled = true;
      });
    }
    apiFetch('/api/pending-actions/' + encodeURIComponent(String(id)) + '/decide', {
      method: 'POST',
      body: { decision: decision }
    }).then(function (res) {
      if (res.status === 409) {
        setBanner('dropzone-banner', (res.data && res.data.error) || 'Already processed on another surface.', 'warn');
        loadPendingActions();
        return;
      }
      if (!res.ok) {
        setBanner('dropzone-banner', (res.data && res.data.error) || 'Action failed.', 'err');
        loadPendingActions();
        return;
      }
      setBanner('dropzone-banner', (res.data && res.data.replyText) || 'Processed.', 'ok');
      loadPendingActions();
    }).catch(function () {
      setBanner('dropzone-banner', 'Network error while submitting decision.', 'err');
      if (actionsRow) {
        Array.prototype.forEach.call(actionsRow.querySelectorAll('button'), function (b) {
          b.disabled = false;
        });
      }
    });
  }

  function loadPendingActions() {
    return apiFetch('/api/pending-actions').then(function (res) {
      if (!res.ok) {
        setBanner('dropzone-banner', (res.data && res.data.error) || 'Failed loading pending actions.', 'err');
        return;
      }
      var pending = res.data.pending || [];
      var resolved = res.data.recentResolved || [];
      updatePendingBadge(pending.length);

      var pList = byId('pending-list');
      clearEl(pList);
      if (pending.length === 0) {
        pList.appendChild(el('p', 'muted small', 'All clear — no pending approval cards right now.'));
      } else {
        pending.forEach(function (item) {
          pList.appendChild(renderPendingCard(item, false));
        });
      }

      var rList = byId('resolved-list');
      clearEl(rList);
      if (resolved.length === 0) {
        rList.appendChild(el('p', 'muted small', 'No resolved cards yet.'));
      } else {
        resolved.forEach(function (item) {
          rList.appendChild(renderPendingCard(item, true));
        });
      }

      var shortcutSnippet = byId('shortcut-curl-box');
      if (shortcutSnippet) {
        shortcutSnippet.textContent = [
          'curl -X POST ' + window.location.origin + '/api/dropzone \\\\',
          '  -H "Authorization: Bearer <YOUR_MCP_AUTH_TOKEN>" \\\\',
          '  -H "Content-Type: application/json" \\\\',
          '  -d \\'{"text":"Shared note or task"}\\''
        ].join('\\n');
      }
    });
  }

  function renderBriefing(data) {
    var content = byId('briefing-content');
    clearEl(content);
    var latest = data.latest;
    currentBriefingRunId = latest && latest.runId ? latest.runId : null;

    var upBtn = byId('briefing-up-btn');
    var downBtn = byId('briefing-down-btn');
    if (upBtn) upBtn.disabled = !currentBriefingRunId;
    if (downBtn) downBtn.disabled = !currentBriefingRunId;

    if (!latest) {
      content.appendChild(el('p', 'muted small', 'No Morning Briefing generated yet. Click "Generate Briefing Now" above.'));
    } else {
      var meta = el('div', 'inline-actions');
      meta.appendChild(el('span', 'pill', latest.runDate || 'unknown date'));
      meta.appendChild(el('span', latest.fallbackUsed ? 'pill pill-warn' : 'pill pill-safe', latest.status || 'sent'));
      if (latest.modelUsed) meta.appendChild(el('span', 'pill', latest.modelUsed));
      if (latest.feedback) meta.appendChild(el('span', 'pill pill-ui', 'Rated: ' + latest.feedback));
      content.appendChild(meta);
      if (latest.error) {
        content.appendChild(el('div', 'banner banner-warn', latest.error));
      }
      content.appendChild(el('pre', 'card-pre', latest.text || 'Briefing summary text unavailable for this older run.'));
    }

    var metaLine = byId('briefing-meta-line');
    if (metaLine) {
      metaLine.textContent =
        'Open Inbox: ' + (data.openInboxCount || 0) +
        ' | Pending Reminders: ' + (data.pendingRemindersCount || 0) +
        ' | ' + (data.backupLine || '');
    }

    var agendaList = byId('briefing-agenda-list');
    clearEl(agendaList);
    var agenda = data.agendaItems || [];
    if (agenda.length === 0) {
      agendaList.appendChild(el('p', 'muted small', 'No scheduled future briefing agenda items.'));
    } else {
      agenda.forEach(function (item) {
        var row = el('div', 'status-row');
        row.appendChild(el('strong', '', item.target_date));
        row.appendChild(el('span', '', item.text));
        agendaList.appendChild(row);
      });
    }
  }

  function loadBriefing() {
    return apiFetch('/api/briefing').then(function (res) {
      if (!res.ok) {
        setBanner('briefing-banner', (res.data && res.data.error) || 'Failed loading briefing.', 'err');
        return;
      }
      setBanner('briefing-banner', '', '');
      renderBriefing(res.data);
    });
  }

  function loadLedger() {
    var surfaceSel = byId('ledger-surface-filter');
    var surface = surfaceSel ? surfaceSel.value : 'all';
    var url = '/api/ledger?limit=30' + (surface && surface !== 'all' ? '&surface=' + encodeURIComponent(surface) : '');
    return apiFetch(url).then(function (res) {
      if (!res.ok) {
        setBanner('timeline-banner', (res.data && res.data.error) || 'Failed loading timeline.', 'err');
        return;
      }
      setBanner('timeline-banner', '', '');

      var tel = res.data.telemetry || {};
      var dz = tel.dropzone || {};
      var telBox = byId('timeline-telemetry');
      clearEl(telBox);
      [
        { label: 'Verified Actions (7d)', value: String(tel.verifiedActions7d || 0) },
        { label: 'Active Useful Days (14d)', value: String(tel.activeUsefulDays14d || 0) + '/14' },
        { label: 'Dropzone Confirmed', value: String(dz.confirmed || 0) },
        { label: 'Dropzone Confirm Rate', value: dz.confirmRatePct !== null && dz.confirmRatePct !== undefined ? dz.confirmRatePct + '%' : 'n/a' }
      ].forEach(function (t) {
        var tile = el('div', 'stat-tile');
        tile.appendChild(el('div', 'stat-label', t.label));
        tile.appendChild(el('div', 'stat-value', t.value));
        telBox.appendChild(tile);
      });

      var list = byId('ledger-list');
      clearEl(list);
      var entries = res.data.entries || [];
      if (entries.length === 0) {
        list.appendChild(el('p', 'muted small', 'No verified actions recorded for this filter.'));
      } else {
        entries.forEach(function (e) {
          var row = el('div', 'ledger-row');
          var top = el('div', 'inline-actions');
          top.appendChild(el('span', 'pill', e.surface));
          top.appendChild(el('span', 'pill', e.toolName));
          top.appendChild(el('span', 'muted small', e.localTime));
          if (e.modelUsed) top.appendChild(el('span', 'muted small', e.modelUsed));
          row.appendChild(top);
          row.appendChild(el('div', 'small', e.receipt));
          list.appendChild(row);
        });
      }

      var inboxBox = byId('timeline-inbox-list');
      clearEl(inboxBox);
      var inbox = res.data.openInboxItems || [];
      if (inbox.length === 0) {
        inboxBox.appendChild(el('p', 'muted small', 'Inbox is clear.'));
      } else {
        inbox.forEach(function (item) {
          inboxBox.appendChild(el('div', 'status-row', item));
        });
      }

      var remBox = byId('timeline-reminders-list');
      clearEl(remBox);
      var rems = res.data.pendingReminders || [];
      if (rems.length === 0) {
        remBox.appendChild(el('p', 'muted small', 'No pending reminders.'));
      } else {
        rems.forEach(function (r) {
          var row = el('div', 'status-row');
          row.appendChild(el('strong', '', r.localTime));
          row.appendChild(el('span', '', r.message));
          remBox.appendChild(row);
        });
      }
    });
  }

  function applySelectedFile(file) {
    selectedFile = file || null;
    var label = byId('dropzone-file-label');
    if (label) {
      label.textContent = selectedFile ? selectedFile.name + ' (' + Math.ceil(selectedFile.size / 1024) + ' KiB)' : 'No file selected';
    }
  }

  function applyShareTargetParams() {
    var params = new URLSearchParams(window.location.search || '');
    var tabParam = params.get('tab');
    var shareTitle = params.get('share_title') || '';
    var shareText = params.get('share_text') || '';
    var shareUrl = params.get('share_url') || '';
    var parts = [shareTitle, shareText, shareUrl].map(function (s) { return s.trim(); }).filter(Boolean);
    if (parts.length > 0) {
      var dzText = byId('dropzone-text-input');
      if (dzText) dzText.value = parts.join('\\n');
      shareTargetPending = true;
      switchTab('dropzone');
      return;
    }
    if (tabParam && TABS.indexOf(tabParam) >= 0) {
      switchTab(tabParam);
    } else {
      switchTab('chat');
    }
  }

  function bindEvents() {
    var tabbar = byId('pwa-tabbar');
    if (tabbar) {
      Array.prototype.forEach.call(tabbar.querySelectorAll('button[data-tab]'), function (btn) {
        btn.addEventListener('click', function () {
          switchTab(btn.getAttribute('data-tab'));
        });
      });
    }

    var chatForm = byId('chat-form');
    if (chatForm) {
      chatForm.addEventListener('submit', function (ev) {
        ev.preventDefault();
        var input = byId('chat-input');
        var sendBtn = byId('chat-send-btn');
        var msg = input ? input.value.trim() : '';
        if (!msg) return;
        input.value = '';
        sendBtn.disabled = true;
        setBanner('chat-banner', '', '');
        appendChatBubble('user', msg, []);
        apiFetch('/api/chat', {
          method: 'POST',
          body: { message: msg }
        }).then(function (res) {
          sendBtn.disabled = false;
          if (!res.ok) {
            setBanner('chat-banner', (res.data && res.data.error) || 'Chat request failed.', 'err');
            return;
          }
          appendChatBubble('model', res.data.replyText || '', res.data.receipts || []);
          updatePendingBadge(res.data.pendingCount || 0);
        }).catch(function () {
          sendBtn.disabled = false;
          setBanner('chat-banner', 'Network error while sending chat message.', 'err');
        });
      });
    }

    var chatResetBtn = byId('chat-reset-btn');
    if (chatResetBtn) {
      chatResetBtn.addEventListener('click', function () {
        apiFetch('/api/chat/reset', { method: 'POST', body: {} }).then(function (res) {
          if (!res.ok) {
            setBanner('chat-banner', (res.data && res.data.error) || 'Failed resetting chat.', 'err');
            return;
          }
          setBanner('chat-banner', 'Conversation memory cleared.', 'ok');
          loadChatHistory();
        });
      });
    }

    var dropzoneZone = byId('dropzone-drop-area');
    var fileInput = byId('dropzone-file-input');
    if (fileInput) {
      fileInput.addEventListener('change', function () {
        applySelectedFile(fileInput.files && fileInput.files[0]);
      });
    }
    if (dropzoneZone) {
      dropzoneZone.addEventListener('dragover', function (ev) {
        ev.preventDefault();
        dropzoneZone.classList.add('drag-over');
      });
      dropzoneZone.addEventListener('dragleave', function () {
        dropzoneZone.classList.remove('drag-over');
      });
      dropzoneZone.addEventListener('drop', function (ev) {
        ev.preventDefault();
        dropzoneZone.classList.remove('drag-over');
        if (ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0]) {
          applySelectedFile(ev.dataTransfer.files[0]);
        }
      });
    }

    var dropzoneForm = byId('dropzone-form');
    if (dropzoneForm) {
      dropzoneForm.addEventListener('submit', function (ev) {
        ev.preventDefault();
        var submitBtn = byId('dropzone-submit-btn');
        var textInput = byId('dropzone-text-input');
        var textVal = textInput ? textInput.value.trim() : '';
        if (!textVal && !selectedFile) {
          setBanner('dropzone-banner', 'Enter text or attach a file first.', 'warn');
          return;
        }
        submitBtn.disabled = true;
        setBanner('dropzone-banner', 'Extracting structured proposal (zero tools)...', '');

        var reqPromise;
        if (selectedFile) {
          var fd = new FormData();
          if (textVal) fd.append('text', textVal);
          fd.append('file', selectedFile, selectedFile.name);
          reqPromise = apiFetch('/api/dropzone', { method: 'POST', body: fd });
        } else {
          reqPromise = apiFetch('/api/dropzone', { method: 'POST', body: { text: textVal } });
        }

        reqPromise.then(function (res) {
          submitBtn.disabled = false;
          if (!res.ok) {
            setBanner('dropzone-banner', (res.data && res.data.error) || 'Extraction failed.', 'err');
            return;
          }
          if (textInput) textInput.value = '';
          applySelectedFile(null);
          if (fileInput) fileInput.value = '';
          setBanner('dropzone-banner', 'Proposal #' + res.data.id + ' created. Review and tap to commit below.', 'ok');
          loadPendingActions();
        }).catch(function () {
          submitBtn.disabled = false;
          setBanner('dropzone-banner', 'Network error while uploading to Dropzone.', 'err');
        });
      });
    }

    var briefingRunBtn = byId('briefing-run-btn');
    if (briefingRunBtn) {
      briefingRunBtn.addEventListener('click', function () {
        briefingRunBtn.disabled = true;
        setBanner('briefing-banner', 'Generating Morning Briefing...', '');
        apiFetch('/api/briefing/run', { method: 'POST', body: {} }).then(function (res) {
          briefingRunBtn.disabled = false;
          if (!res.ok) {
            setBanner('briefing-banner', (res.data && res.data.error) || 'Failed generating briefing.', 'err');
            return;
          }
          setBanner('briefing-banner', 'Morning Briefing updated.', 'ok');
          loadBriefing();
        }).catch(function () {
          briefingRunBtn.disabled = false;
          setBanner('briefing-banner', 'Network error while generating briefing.', 'err');
        });
      });
    }

    var briefingUpBtn = byId('briefing-up-btn');
    if (briefingUpBtn) {
      briefingUpBtn.addEventListener('click', function () {
        if (!currentBriefingRunId) return;
        apiFetch('/api/briefing/feedback', {
          method: 'POST',
          body: { runId: currentBriefingRunId, feedback: 'up' }
        }).then(function (res) {
          if (res.ok) {
            setBanner('briefing-banner', 'Marked briefing useful.', 'ok');
            loadBriefing();
          } else {
            setBanner('briefing-banner', (res.data && res.data.error) || 'Failed saving feedback.', 'err');
          }
        }).catch(function () {
          setBanner('briefing-banner', 'Network error while saving feedback.', 'err');
        });
      });
    }

    var briefingDownBtn = byId('briefing-down-btn');
    if (briefingDownBtn) {
      briefingDownBtn.addEventListener('click', function () {
        if (!currentBriefingRunId) return;
        apiFetch('/api/briefing/feedback', {
          method: 'POST',
          body: { runId: currentBriefingRunId, feedback: 'down' }
        }).then(function (res) {
          if (res.ok) {
            setBanner('briefing-banner', 'Feedback saved.', 'ok');
            loadBriefing();
          } else {
            setBanner('briefing-banner', (res.data && res.data.error) || 'Failed saving feedback.', 'err');
          }
        }).catch(function () {
          setBanner('briefing-banner', 'Network error while saving feedback.', 'err');
        });
      });
    }

    var surfaceFilter = byId('ledger-surface-filter');
    if (surfaceFilter) {
      surfaceFilter.addEventListener('change', loadLedger);
    }
  }

  function handleAuthEvent(detail) {
    var wasAuthenticated = isAuthenticated;
    var authed = Boolean(detail && detail.authenticated);
    isAuthenticated = authed;
    csrfToken = authed && detail.csrfToken ? detail.csrfToken : '';
    if (!authed) {
      // Only wipe DOM on true -> false transitions (explicit logout / 401 expiry)
      // so share-target prefill survives initial unauthenticated session bootstrap.
      if (wasAuthenticated) {
        clearPrivateDom();
      }
      return;
    }
    if (shareTargetPending) {
      shareTargetPending = false;
      if (window.history && window.history.replaceState) {
        window.history.replaceState(null, '', window.location.pathname || '/');
      }
    }
    loadPendingActions();
    refreshActiveTab();
  }

  window.addEventListener('kairos:auth', function (ev) {
    handleAuthEvent(ev.detail);
  });

  window.addEventListener('kairos:refresh', function () {
    if (!isAuthenticated) return;
    loadPendingActions();
    refreshActiveTab();
  });

  bindEvents();
  applyShareTargetParams();

  if (window.__KAIROS_AUTH__ && window.__KAIROS_AUTH__.authenticated) {
    handleAuthEvent(window.__KAIROS_AUTH__);
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(function () {});
  }
}

initKairosPwa();
`;
