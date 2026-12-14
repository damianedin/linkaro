// Panel administratora LINKARO MVP. Bez innerHTML: cała treść z API trafia przez textContent.
(() => {
  const PAGE_SIZE = 50;
  const state = { status: '', contact: 'all', q: '', source: 'real', realSource: 'real', offset: 0, total: 0, selectedId: null };

  const $ = (id) => document.getElementById(id);

  const STATUS_LABEL = { pending: 'Oczekuje', approved: 'Zatwierdzona', rejected: 'Odrzucona' };
  const SOURCE_LABEL = { companies_house: 'Companies House', legacy_base: 'Baza legacy', manual: 'Dodane ręcznie', fixture: 'TEST (fixture)' };
  const DUPLICATE_REASON = {
    company_number: 'ten sam numer Companies House',
    email: 'ten sam e-mail',
    domain: 'ta sama domena strony',
    name_postcode: 'ta sama nazwa i kod pocztowy',
    similar_name: 'podobna nazwa w tej samej okolicy',
  };
  const VERDICT_LABEL = { confirmed: 'ta sama firma', probable: 'do sprawdzenia' };
  const VERIFICATION_LABEL = { needs_review: 'Do weryfikacji', verified: 'Zweryfikowany', rejected: 'Odrzucony' };
  const VERIFICATION_KIND = { needs_review: 'pending', verified: 'approved', rejected: 'rejected' };
  const WEBSITE_LABEL = { confirmed: 'potwierdzona', probable: 'prawdopodobna', not_found: 'nie znaleziono', conflict: 'konflikt', unknown: 'nie sprawdzono' };
  const KIND_LABEL = { general: 'ogólny', personal: 'imienny' };
  const EVIDENCE_LABEL = {
    nameOnPage: 'nazwa firmy na stronie',
    postcodeOnPage: 'kod pocztowy na stronie',
    numberNearName: 'numer rejestrowy przy nazwie',
    companyNumberOnPage: 'numer rejestrowy na stronie',
  };

  /** Dowody z dopasowania strony: każdy wskaźnik jako tak/nie. */
  function evidenceText(evidence) {
    if (!evidence) return 'brak danych';
    return Object.entries(EVIDENCE_LABEL)
      .map(([key, label]) => `${label}: ${evidence[key] ? 'tak' : 'nie'}`)
      .join(', ');
  }
  const MX_LABEL = { ok: 'MX OK', missing: 'brak MX', unknown: 'MX ?' };
  const REVIEW_LABEL = { needs_review: 'do weryfikacji', accepted: 'zaakceptowany', rejected: 'odrzucony' };
  const HISTORY_LABEL = { set: 'ustawiono', conflict: 'konflikt (nie nadpisano)' };

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (key === 'class') node.className = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else if (value === false || value === null || value === undefined) continue;
      else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, value);
    }
    for (const child of children) node.append(child);
    return node;
  }

  function pill(kind, text) {
    return el('span', { class: `pill ${kind}` }, [document.createTextNode(text)]);
  }

  function notify(scope, message, kind) {
    const box = $(`notice-${scope}`);
    box.textContent = message;
    box.className = `notice ${kind}`;
    box.classList.remove('hidden');
    window.clearTimeout(box._timer);
    box._timer = window.setTimeout(() => box.classList.add('hidden'), 4000);
  }

  async function api(path, options = {}) {
    const response = await fetch(path, {
      credentials: 'same-origin',
      headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
      ...options,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = data?.error?.message ?? `Błąd ${response.status}`;
      const error = new Error(message);
      error.status = response.status;
      error.duplicates = data?.duplicates;
      error.data = data;
      throw error;
    }
    return data;
  }

  // ---- Firmy ----

  async function loadCompanies() {
    const params = new URLSearchParams({
      limit: String(PAGE_SIZE),
      offset: String(state.offset),
      source: state.source,
      contact: state.contact,
    });
    if (state.status) params.set('status', state.status);
    if (state.q) params.set('q', state.q);
    try {
      const data = await api(`/api/companies?${params.toString()}`);
      state.total = data.total;
      renderCounts(data.counts);
      renderCompanies(data.items);
    } catch (error) {
      notify('companies', error.message, 'error');
    }
  }

  function renderCounts(counts) {
    $('count-real').textContent = String(counts.real);
    $('count-queued').textContent = String(counts.queued ?? 0);
    $('count-promoted-today').textContent = String(counts.promoted_today ?? 0);
    $('count-companies-house').textContent = String(counts.companies_house);
    $('count-legacy').textContent = String(counts.legacy_base);
    $('count-fixture').textContent = String(counts.fixture);
  }

  function setFixtureMode(enabled) {
    state.source = enabled ? 'fixture' : state.realSource;
    $('fixture-toggle').checked = enabled;
    $('source-filter').disabled = enabled;
    $('source-filter').value = state.realSource;
    $('fixture-banner').classList.toggle('hidden', !enabled);
    $('count-fixture-wrap').classList.toggle('hidden', !enabled);
    $('count-companies-house-wrap').classList.toggle('hidden', enabled);
    $('count-legacy-wrap').classList.toggle('hidden', enabled);
    $('count-real').closest('.count-chip').classList.toggle('hidden', enabled);
  }

  /** Adres WWW jako link tylko dla http(s); reszta jako tekst. Treść z API wyłącznie przez textContent. */
  function websiteCell(company) {
    if (!company.website) return el('span', { class: 'muted' }, [document.createTextNode('—')]);
    const host = company.domain ?? company.website;
    const safe = /^https?:\/\//i.test(company.website);
    const label = safe
      ? el('a', { href: company.website, target: '_blank', rel: 'noopener noreferrer' }, [document.createTextNode(host)])
      : document.createTextNode(host);
    return el('span', {}, [label, document.createTextNode(' '), el('span', { class: 'muted' }, [
      document.createTextNode(`(${WEBSITE_LABEL[company.website_status] ?? company.website_status})`),
    ])]);
  }

  /** Strona FB jako link wyłącznie dla kanonicznego adresu facebook.com (API zapisuje tylko taki). */
  function facebookCell(company) {
    const url = company.facebook_url;
    if (!url || !/^https:\/\/www\.facebook\.com\/\S+$/.test(url)) return el('span', { class: 'muted' }, [document.createTextNode('—')]);
    let label = url.slice('https://www.facebook.com/'.length);
    try { label = decodeURIComponent(label); } catch { /* etykieta bez dekodowania */ }
    return el('a', {
      class: 'fb-link', href: url, target: '_blank', rel: 'noopener noreferrer', title: `Otwórz stronę FB: ${url}`,
      onclick: (event) => event.stopPropagation(),
    }, [el('span', {}, [document.createTextNode(label)])]);
  }

  function emailCell(company) {
    if (!company.email) return el('span', { class: 'muted' }, [document.createTextNode('Nie znaleziono')]);
    return el('span', {}, [document.createTextNode(company.email)]);
  }

  /** Stan zaproszenia w wierszu: przycisk „Wyślij”, „Wysłano” z datą, „Ponów” po błędzie albo „Wypisana”. */
  function previewMailButton(company) {
    return el('button', {
      type: 'button',
      class: 'btn preview-mail',
      title: `Pokaż mail, który dostanie ${company.name}`,
      onclick: (event) => {
        event.stopPropagation();
        openMailModal(company);
      },
      onkeydown: (event) => event.stopPropagation(),
    }, [document.createTextNode('Pokaż mail')]);
  }

  function sendState(company) {
    if (company.send_status === 'sent') {
      const sent = el('span', { class: 'sent-badge', title: 'Zaproszenie wysłane' }, [document.createTextNode(`Wysłano ${formatDate(company.send_sent_at)}`)]);
      if (company.followup_sent_at) {
        return el('span', { class: 'row-actions' }, [sent, el('span', { class: 'sent-badge' }, [document.createTextNode(`Przypomniano ${formatDate(company.followup_sent_at)}`)])]);
      }
      if (!company.followup_due) return sent;
      const remind = el('button', {
        type: 'button',
        class: 'btn send',
        title: 'Brak odpowiedzi od 7 dni: wyślij jedno przypomnienie',
        onclick: (event) => {
          event.stopPropagation();
          sendReminder(company, remind);
        },
        onkeydown: (event) => event.stopPropagation(),
      }, [document.createTextNode('Przypomnij')]);
      return el('span', { class: 'row-actions' }, [sent, remind]);
    }
    if (company.send_status === 'sending') return el('span', { class: 'muted' }, [document.createTextNode('Wysyłanie…')]);
    if (company.contact_hold) return el('span', { class: 'muted' }, [document.createTextNode('Wypisana')]);
    const failed = company.send_status === 'failed';
    const button = el('button', {
      type: 'button',
      class: 'btn send',
      onclick: (event) => {
        event.stopPropagation();
        sendInvitation(company, button);
      },
      onkeydown: (event) => event.stopPropagation(),
    }, [document.createTextNode(failed ? 'Ponów' : 'Wyślij')]);
    if (!failed) return button;
    return el('span', {}, [button, el('span', { class: 'send-note' }, [document.createTextNode('poprzednia próba nieudana')])]);
  }

  /** Komórka „Zaproszenie”: stan wysyłki (albo „Wyślij”) i podgląd maila dla tej firmy. */
  const INBOX_LABEL = {
    reply: 'Odpowiedziała',
    unsubscribe: 'Wypis',
    bounce: 'Zwrot: zły adres',
    auto_reply: 'Autoodpowiedź',
  };

  /** Dodatkowe oznaczenia: rejestracja, poczta od firmy i powód, dla którego automat jej nie obsłuży. */
  function companyBadges(company) {
    const badge = (kind, text, title) => el('span', { class: `state-badge ${kind}`, ...(title ? { title } : {}) }, [document.createTextNode(text)]);
    const badges = [];
    if (company.registered) badges.push(badge('ok', 'Zarejestrowana'));
    if (company.inbox_kind) badges.push(badge(company.inbox_kind === 'reply' ? 'info' : 'warn', INBOX_LABEL[company.inbox_kind] ?? company.inbox_kind));
    if (!company.registered && !company.send_status && company.manual_only?.length) {
      badges.push(badge('quiet', 'tylko ręcznie', `AUTO MODE pomija: ${company.manual_only.join(', ')}`));
    }
    return badges;
  }

  function sendCell(company) {
    if (company.source_code === 'fixture') return el('span', { class: 'muted' }, [document.createTextNode('—')]);
    const actions = company.registered && company.send_status !== 'sent' ? [] : [sendState(company)];
    if (company.email) actions.push(previewMailButton(company));
    return el('span', { class: 'row-actions' }, [...actions, ...companyBadges(company)]);
  }

  function canSendNow(company) {
    return company.source_code !== 'fixture' && Boolean(company.email) && !company.contact_hold
      && !company.registered && company.send_status !== 'sent' && company.send_status !== 'sending';
  }

  /**
   * Podgląd maila rysujemy w Shadow DOM zamiast w <iframe>: część przeglądarek i blokerów
   * nie wyświetla ramek z panelu (pusty granatowy prostokąt). Style maila zostają odizolowane
   * od panelu, a treść przechodzi przez parser bez wykonywania skryptów i jest dodatkowo czyszczona.
   */
  const EMAIL_UNSAFE_TAGS = 'script, iframe, frame, object, embed, link, meta, base, form, input, button, textarea, select';
  const EMAIL_CANVAS_CSS = ':host { display: block; overflow: auto; background: #121a30; color-scheme: light; }'
    + ' .email-root { min-height: 100%; }';

  function sanitizeEmailDocument(doc) {
    doc.querySelectorAll(EMAIL_UNSAFE_TAGS).forEach((node) => node.remove());
    doc.querySelectorAll('*').forEach((node) => {
      for (const attr of [...node.attributes]) {
        const name = attr.name.toLowerCase();
        const value = attr.value.trim().toLowerCase();
        if (name.startsWith('on')) node.removeAttribute(attr.name);
        else if (['href', 'src', 'background', 'xlink:href', 'action', 'formaction'].includes(name)
          && (value.startsWith('javascript:') || value.startsWith('vbscript:'))) node.removeAttribute(attr.name);
      }
    });
    doc.querySelectorAll('a[href]').forEach((link) => {
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    });
  }

  function renderEmailCanvas(host, html) {
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    if (!html) {
      shadow.replaceChildren();
      return;
    }
    const doc = new DOMParser().parseFromString(html, 'text/html');
    sanitizeEmailDocument(doc);
    const base = document.createElement('style');
    base.textContent = EMAIL_CANVAS_CSS;
    const root = document.createElement('div');
    root.className = 'email-root';
    const bodyStyle = doc.body.getAttribute('style');
    if (bodyStyle) root.setAttribute('style', bodyStyle);
    root.append(...[...doc.body.childNodes].map((node) => document.importNode(node, true)));
    const styles = [...doc.querySelectorAll('style')]
      .filter((style) => !root.contains(style))
      .map((style) => document.importNode(style, true));
    shadow.replaceChildren(base, ...styles, root);
    host.scrollTop = 0;
  }

  let mailModalCompany = null;
  let mailModalRequest = 0;
  const mailModalSendLabel = $('mail-modal-send').textContent;

  async function openMailModal(company) {
    const modal = $('mail-modal');
    const request = ++mailModalRequest;
    mailModalCompany = company;
    $('mail-modal-title').textContent = company.name;
    $('mail-modal-meta').textContent = company.email ?? '';
    $('mail-modal-state').textContent = 'Ładowanie podglądu…';
    renderEmailCanvas($('mail-modal-frame'), '');
    $('mail-modal-note').textContent = '';
    const send = $('mail-modal-send');
    const reminder = Boolean(company.followup_due);
    send.hidden = !reminder && !canSendNow(company);
    send.disabled = true;
    send.textContent = reminder ? 'Wyślij przypomnienie' : mailModalSendLabel;
    if (!modal.open) modal.showModal();
    try {
      const preview = await api(`/api/outreach/companies/${encodeURIComponent(company.id)}/${reminder ? 'followup-preview' : 'preview'}`);
      if (request !== mailModalRequest) return;
      $('mail-modal-meta').textContent = `Do: ${preview.company.email ?? 'brak adresu'} · Temat: ${preview.email.subject}`;
      renderEmailCanvas($('mail-modal-frame'), preview.email.html);
      $('mail-modal-state').textContent = '';
      // O prawie do przypomnienia decyduje serwer (followup_due i ponownie przy wysyłce).
      const blockers = reminder ? [] : preview.eligibility.blockers.map((blocker) => blocker.label);
      $('mail-modal-note').textContent = blockers.length > 0
        ? `Nie można wysłać: ${blockers.join(', ')}.`
        : `Nazwa w powitaniu: ${preview.company.name}.`;
      send.disabled = !reminder && !preview.eligibility.eligible;
    } catch (error) {
      if (request !== mailModalRequest) return;
      $('mail-modal-state').textContent = `Nie udało się pobrać podglądu: ${error.message}`;
    }
  }

  function closeMailModal() {
    mailModalRequest += 1;
    mailModalCompany = null;
    if ($('mail-modal').open) $('mail-modal').close();
  }

  async function sendInvitation(company, button) {
    if (!company.email) return;
    if (!window.confirm(`Wysłać zaproszenie LINKARO do ${company.name} <${company.email}>?\nWysłanej wiadomości nie da się cofnąć.`)) return;
    if (button) {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      button.textContent = 'Wysyłanie…';
    }
    try {
      await api(`/api/outreach/companies/${encodeURIComponent(company.id)}/send`, { method: 'POST', body: JSON.stringify({ confirm: true }) });
      notify('companies', `Zaproszenie wysłane do ${company.email}.`, 'ok');
    } catch (error) {
      const reasons = Array.isArray(error.data?.blockers) && error.data.blockers.length > 0
        ? ` (${error.data.blockers.map((blocker) => blocker.label).join('; ')})`
        : '';
      notify('companies', `${error.message}${reasons}`, 'error');
    }
    await loadCompanies();
    loadAutoMode();
    if (state.selectedId === company.id) await openCompany(company.id);
  }

  async function sendReminder(company, button) {
    if (!window.confirm(`Wysłać przypomnienie do ${company.name} <${company.email}>?\nNajpierw upewnij się, że firma nie odpisała. Wysłanej wiadomości nie da się cofnąć.`)) return;
    if (button) {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      button.textContent = 'Wysyłanie…';
    }
    try {
      await api(`/api/outreach/companies/${encodeURIComponent(company.id)}/followup`, { method: 'POST', body: JSON.stringify({ confirm: true }) });
      notify('companies', `Przypomnienie wysłane do ${company.email}.`, 'ok');
    } catch (error) {
      notify('companies', error.message, 'error');
    }
    await loadCompanies();
    loadAutoMode();
    if (state.selectedId === company.id) await openCompany(company.id);
  }

  async function unsubscribeCompany(company) {
    if (!window.confirm(`Wypisać ${company.name}? Firma nie dostanie już żadnej wiadomości (np. po odpowiedzi „Unsubscribe”).`)) return;
    try {
      await api(`/api/companies/${encodeURIComponent(company.id)}/unsubscribe`, { method: 'POST', body: '{}' });
      notify('companies', 'Firma wypisana. Nie dostanie już wiadomości.', 'ok');
    } catch (error) {
      notify('companies', error.message, 'error');
    }
    await loadCompanies();
    await openCompany(company.id);
  }

  function renderCompanies(items) {
    const body = $('companies-body');
    body.replaceChildren(
      ...items.map((company) =>
        el('tr', {
          tabindex: '0',
          class: company.source_code === 'fixture' ? 'fixture-row' : '',
          'aria-selected': String(company.id === state.selectedId),
          dataset: { id: company.id },
          onclick: () => openCompany(company.id),
          onkeydown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              openCompany(company.id);
            }
          },
        }, [
          el('td', {}, [el('strong', {}, [document.createTextNode(company.name)])]),
          el('td', {}, [websiteCell(company)]),
          el('td', {}, [emailCell(company)]),
          el('td', {}, [facebookCell(company)]),
          el('td', { class: 'send-cell' }, [sendCell(company)]),
        ]),
      ),
    );
    $('companies-empty').classList.toggle('hidden', items.length > 0);
    const from = state.total === 0 ? 0 : state.offset + 1;
    const to = Math.min(state.offset + PAGE_SIZE, state.total);
    $('page-info').textContent = `${from}–${to} z ${state.total}`;
    $('prev').disabled = state.offset === 0;
    $('next').disabled = state.offset + PAGE_SIZE >= state.total;
  }

  let detailReturnFocus = null;

  // Wysokość przyklejonego nagłówka (zmienia się przy zawijaniu na węższych ekranach) dla pozycji karty firmy.
  const headerEl = document.querySelector('header');
  if (headerEl && 'ResizeObserver' in window) {
    new ResizeObserver(() => document.documentElement.style.setProperty('--header-h', `${headerEl.offsetHeight}px`)).observe(headerEl);
  }

  function setDetailOpen(open) {
    const wasOpen = document.body.classList.contains('detail-open');
    document.body.classList.toggle('detail-open', open);
    $('layout-detail').setAttribute('aria-hidden', String(!open));
    if (open && !wasOpen) {
      detailReturnFocus = document.activeElement;
      $('detail-close').focus({ preventScroll: true });
    }
    if (!open) {
      state.selectedId = null;
      for (const row of document.querySelectorAll('#companies-body tr[aria-selected="true"]')) row.setAttribute('aria-selected', 'false');
      if (wasOpen && detailReturnFocus instanceof HTMLElement) detailReturnFocus.focus({ preventScroll: true });
    }
  }

  async function openCompany(id) {
    state.selectedId = id;
    for (const row of document.querySelectorAll('#companies-body tr')) {
      row.setAttribute('aria-selected', String(row.dataset.id === id));
    }
    setDetailOpen(true);
    try {
      const data = await api(`/api/companies/${id}`);
      renderDetail(data);
    } catch (error) {
      notify('companies', error.message, 'error');
    }
  }

  function field(label, value) {
    return [el('dt', {}, [document.createTextNode(label)]), el('dd', {}, [document.createTextNode(value ?? '—')])];
  }

  /** Link tylko dla http(s); inaczej sam tekst. */
  function safeLink(url, label) {
    if (!url) return document.createTextNode('—');
    if (!/^https?:\/\//i.test(url)) return document.createTextNode(label ?? url);
    return el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, [document.createTextNode(label ?? url)]);
  }

  function emailsBlock(company, emails) {
    const list = emails.length
      ? el('ul', { class: 'muted' }, emails.map((item) => el('li', {}, [
          document.createTextNode(`${item.email} — ${KIND_LABEL[item.kind] ?? item.kind}, ${MX_LABEL[item.mx_status] ?? item.mx_status}, dopasowanie: ${item.match_level === 'strong' ? 'mocne' : 'średnie'}, ${REVIEW_LABEL[item.review_status] ?? item.review_status} · źródło: `),
          safeLink(item.source_page_url, item.source_page_url),
          document.createTextNode(` · pobrano ${formatDate(item.retrieved_at)}`),
        ])))
      : el('p', { class: 'muted' }, [document.createTextNode('Brak adresów e-mail na stronach firmy.')]);
    return [
      el('h3', { style: 'font-size:14px;margin:16px 0 6px' }, [document.createTextNode('Adresy e-mail ze stron firmy')]),
      list,
    ];
  }

  function historyBlock(history) {
    if (!history.length) return el('p', { class: 'muted' }, [document.createTextNode('Brak zmian pól kontaktowych.')]);
    return el('ul', { class: 'muted' }, history.map((item) => el('li', {}, [
      document.createTextNode(`${formatDate(item.retrieved_at)} · ${HISTORY_LABEL[item.action] ?? item.action} · ${item.field}: ${item.old_value ? `${item.old_value} → ` : ''}${item.new_value}`),
    ])));
  }

  /** Poczta od firmy. Treść pochodzi z zewnątrz, więc trafia do strony wyłącznie jako tekst. */
  const stateTag = (kind, text) => el('span', { class: `state-badge ${kind}` }, [document.createTextNode(text)]);

  const CLIENT_KIND_LABEL = {
    reply: 'Odpowiedź firmy',
    unsubscribe: 'Prośba o wypis',
    unmatched_unsubscribe: 'Prośba o wypis (nieznany adres)',
    bounce: 'Zwrot: adres nie działa',
    auto_reply: 'Autoodpowiedź firmy',
  };
  const SENT_LABEL = { first_contact: 'Pierwszy kontakt', followup: 'Follow-up' };

  /** Etykieta rodzaju: wiadomości z firmy testowej zawsze pokazują TEST. */
  function kindLabel(entry) {
    return entry.is_test ? 'TEST' : (CLIENT_KIND_LABEL[entry.kind] ?? entry.kind);
  }

  async function runInboxAction(action) {
    try {
      await action();
    } catch (error) {
      notify('inbox', error.message, 'error');
    }
  }

  /** Pasek cofnięcia po usunięciu: przywraca wiersze jednym kliknięciem. */
  function showUndo(message, restore, onChange) {
    const notice = $('notice-inbox');
    notice.replaceChildren(
      textNode(message),
      el('button', {
        type: 'button',
        class: 'btn-quiet',
        onclick: () => runInboxAction(async () => {
          await restore();
          notice.classList.add('hidden');
          onChange();
        }),
      }, [textNode('COFNIJ')]),
    );
    notice.classList.remove('hidden');
  }

  function setReadState(entry, read, onChange) {
    return runInboxAction(async () => {
      await api(`/api/inbox/${encodeURIComponent(entry.id)}/${read ? 'read' : 'unread'}`, { method: 'POST', body: '{}' });
      onChange();
    });
  }

  function deleteMessage(entry, onChange) {
    if (!window.confirm('Usunąć tę wiadomość ze Skrzynki?\nBlokady kontaktu i historia wysyłki zostają bez zmian.')) return;
    runInboxAction(async () => {
      await api(`/api/inbox/${encodeURIComponent(entry.id)}/delete`, { method: 'POST', body: '{}' });
      showUndo('Wiadomość usunięta ze Skrzynki.', () => api(`/api/inbox/${encodeURIComponent(entry.id)}/restore`, { method: 'POST', body: '{}' }), onChange);
      onChange();
    });
  }

  function deleteConversation(thread, onChange) {
    const question = thread.unmatched
      ? 'Usunąć nieprzypisaną korespondencję z tego adresu ze Skrzynki?'
      : 'Usunąć całą konwersację z tej firmy ze Skrzynki?\nWypis, zwrot i blokada kontaktu zostają, a historia wysyłki nie zmienia się.';
    if (!window.confirm(question)) return;
    runInboxAction(async () => {
      const base = thread.unmatched ? '/api/inbox/unmatched' : `/api/companies/${encodeURIComponent(thread.company_id)}/inbox`;
      const body = thread.unmatched ? JSON.stringify({ from: thread.from_email }) : '{}';
      await api(`${base}/delete`, { method: 'POST', body });
      showUndo('Konwersacja usunięta ze Skrzynki.', () => api(`${base}/restore`, { method: 'POST', body }), onChange);
      onChange();
    });
  }

  /** Wiadomość od firmy z akcjami: intencja, podgląd szkicu, przeczytane, usuń (z potwierdzeniem). */
  function messageNode(entry, onChange) {
    const unread = !entry.read_at;
    const draftHost = el('div', { class: 'draft-host' });
    const meta = [el('strong', {}, [textNode(`${kindLabel(entry)} · ${formatDate(entry.at)}`)])];
    if (entry.intent) meta.push(stateTag('info', `INTENCJA: ${entry.intent}`));
    if (unread) meta.push(stateTag('warn', 'nowa'));
    return el('article', { class: `inbox-item from-client${entry.is_test ? ' is-test' : ''}${entry.kind === 'bounce' ? ' is-bounce' : ''}${unread ? ' unread' : ''}` }, [
      el('div', { class: 'inbox-meta' }, meta),
      el('div', { class: 'muted' }, [textNode(`Od: ${entry.from_email ?? ''} · Temat: ${entry.subject ?? ''}`)]),
      ...(entry.body
        ? [el('div', { class: 'msg-body' }, [textNode(entry.body)])]
        : [
            el('p', {}, [textNode(entry.snippet ?? '')]),
            ...(entry.kind === 'bounce' || entry.kind === 'auto_reply'
              ? []
              : [el('p', { class: 'muted' }, [textNode('Pełna treść niedostępna: wiadomość sprzed zapisu pełnej treści. Widoczny tylko podgląd.')])]),
          ]),
      el('div', { class: 'msg-actions' }, [
        el('button', { type: 'button', class: 'btn-quiet', onclick: () => setReadState(entry, unread, onChange) }, [
          textNode(unread ? 'OZNACZ JAKO PRZECZYTANE' : 'OZNACZ JAKO NIEPRZECZYTANE'),
        ]),
        ...(entry.draft_status ? [el('button', { type: 'button', class: 'btn-quiet', onclick: () => loadDraftPreview(entry, draftHost) }, [textNode('PODGLĄD ODPOWIEDZI')])] : []),
        el('button', { type: 'button', class: 'btn-quiet danger', onclick: () => deleteMessage(entry, onChange) }, [textNode('USUŃ')]),
      ]),
      draftHost,
    ]);
  }

  const DRAFT_STATUS = {
    READY_FOR_DAMIAN: ['info', 'GOTOWE DLA DAMIANA'],
    BLOCKED: ['warn', 'ZABLOKOWANE PRZEZ REVIEW'],
    NEEDS_DAMIAN: ['warn', 'NEEDS DAMIAN'],
  };

  /** Podgląd szkicu. Tylko odczyt i zatwierdzenie; odpowiedź nie jest wysyłana z tego widoku. */
  async function loadDraftPreview(entry, host) {
    host.replaceChildren(el('p', { class: 'muted' }, [textNode('Ładowanie szkicu…')]));
    try {
      const { draft } = await api(`/api/inbox/${encodeURIComponent(entry.id)}/draft`);
      host.replaceChildren(draftPanel(entry, draft, () => loadDraftPreview(entry, host)));
    } catch (error) {
      host.replaceChildren(el('p', { class: 'muted' }, [textNode(error.status === 404 ? 'Brak przygotowanej odpowiedzi dla tej wiadomości.' : `Nie udało się pobrać szkicu: ${error.message}`)]));
    }
  }

  function draftPanel(entry, draft, reload) {
    const [tone, label] = DRAFT_STATUS[draft.review_status] ?? ['', draft.review_status];
    const parts = [el('div', { class: 'inbox-meta' }, [el('strong', {}, [textNode('PRZYGOTOWANA ODPOWIEDŹ')]), stateTag('info', `INTENCJA: ${draft.intent}`), stateTag(tone, label)])];
    if (draft.is_test) parts.push(el('p', { class: 'muted' }, [textNode('Firma testowa (INTERNAL TEST): szkic tylko do podglądu, nigdy nie wysyłany.')]));
    if (draft.body) {
      parts.push(el('div', { class: 'muted' }, [textNode(`Temat: ${draft.subject ?? ''}`)]));
      parts.push(el('pre', { class: 'draft-body' }, [textNode(draft.body)]));
    }
    for (const note of draft.notes ?? []) parts.push(el('p', { class: 'muted' }, [textNode(`Uwaga: ${note}`)]));
    for (const issue of draft.review_issues ?? []) parts.push(el('p', { class: 'muted' }, [textNode(`Review: ${issue}`)]));
    if (draft.review_status === 'NEEDS_DAMIAN') parts.push(el('p', { class: 'muted' }, [textNode('Nie przygotowano odpowiedzi na siłę: przeczytaj wiadomość klienta powyżej.')]));
    if (draft.approved_at) {
      parts.push(stateTag('ok', 'ZATWIERDZONE PRZEZ WŁAŚCICIELA · NIE WYSŁANO'));
    } else if (draft.review_status === 'READY_FOR_DAMIAN' && !draft.is_test) {
      parts.push(el('button', {
        type: 'button',
        class: 'btn-quiet',
        onclick: () => runInboxAction(async () => {
          await api(`/api/inbox/${encodeURIComponent(entry.id)}/draft/approve`, { method: 'POST', body: '{}' });
          reload();
        }),
      }, [textNode('ZATWIERDŹ (BEZ WYSYŁKI)')]));
    }
    return el('div', { class: 'draft-panel' }, parts);
  }

  /** Wiadomość wysłana przez system: pierwszy kontakt lub follow-up. Nie da się jej usunąć ze Skrzynki. */
  function systemEntryNode(entry) {
    return el('article', { class: 'inbox-item from-system' }, [
      el('div', { class: 'inbox-meta' }, [
        el('strong', {}, [textNode(`${SENT_LABEL[entry.label] ?? 'Wysłano przez system'} · ${formatDate(entry.at)}`)]),
        stateTag('', 'system'),
      ]),
      el('div', { class: 'muted' }, [textNode(`Do: ${entry.from_email ?? ''}`)]),
      el('p', { class: 'muted' }, [textNode('Treść wysłanej wiadomości nie jest przechowywana w tym widoku.')]),
    ]);
  }

  function entryNode(entry, onChange) {
    return entry.type === 'sent' ? systemEntryNode(entry) : messageNode(entry, onChange);
  }

  /** Oś czasu od najstarszej do najnowszej; przychodzi z serwera już posortowana. */
  async function loadTimeline(companyId) {
    const { timeline } = await api(`/api/companies/${encodeURIComponent(companyId)}/inbox`);
    return timeline.map((entry) => ({ ...entry, at: new Date(entry.at) }));
  }

  /** Karta firmy: pełna korespondencja w tym samym porządku co w Skrzynce. */
  function conversationBlock(companyId) {
    const body = el('div', {}, [el('p', { class: 'muted' }, [textNode('Ładowanie korespondencji…')])]);
    const render = () => loadTimeline(companyId)
      .then((entries) => {
        body.replaceChildren(...(entries.length
          ? entries.map((entry) => entryNode(entry, render))
          : [el('p', { class: 'muted' }, [textNode('Brak korespondencji z tą firmą.')])]));
        if (entries.some((entry) => entry.type === 'incoming' && !entry.read_at)) markCompanyRead(companyId);
      })
      .catch((error) => body.replaceChildren(el('p', { class: 'muted' }, [textNode(`Nie udało się pobrać korespondencji: ${error.message}`)])));
    render();
    return el('div', { class: 'inbox-block', 'aria-label': 'Korespondencja z firmą' }, [
      el('h3', { style: 'font-size:14px;margin:16px 0 6px' }, [textNode('Korespondencja')]),
      body,
    ]);
  }

  async function markCompanyRead(companyId) {
    try {
      await api(`/api/companies/${encodeURIComponent(companyId)}/inbox/read`, { method: 'POST', body: '{}' });
      refreshInboxCount();
    } catch {
      /* Brak oznaczenia nie blokuje podglądu; licznik odświeży się przy następnym odczycie. */
    }
  }

  // ---- Skrzynka: firmy → konwersacja → wiadomości ----

  const INBOX_FILTERS = [
    ['all', 'WSZYSTKIE'],
    ['unread', 'NIEPRZECZYTANE'],
    ['unmatched', 'NIEPRZYPISANE'],
    ['test', 'TEST'],
    ['system', 'BOUNCE / SYSTEM'],
  ];
  const inboxView = { filter: 'all', openKey: null, menuKey: null };

  function setInboxCount(unread) {
    const counter = $('inbox-count');
    counter.textContent = String(unread);
    counter.classList.toggle('hidden', unread === 0);
    counter.setAttribute('aria-label', `nieprzeczytane wiadomości: ${unread}`);
  }

  async function refreshInboxCount() {
    try {
      const { unread } = await api('/api/inbox');
      setInboxCount(unread);
    } catch {
      /* Licznik zostaje z poprzednią wartością. */
    }
  }

  function threadStatus(thread) {
    if (thread.is_test) return ['info', 'TEST'];
    if (thread.unmatched) return ['', 'Nieprzypisane'];
    if (thread.last_kind === 'unsubscribe' || thread.last_kind === 'unmatched_unsubscribe') return ['warn', 'Prośba o wypis · nie wysyłać'];
    if (thread.last_kind === 'bounce') return ['warn', 'Zwrot: adres nie działa'];
    return ['info', 'Odpowiedź firmy'];
  }

  function renderInboxFilters(counts) {
    $('inbox-filters').replaceChildren(...INBOX_FILTERS.map(([key, label]) => el('button', {
      type: 'button',
      class: `inbox-chip${inboxView.filter === key ? ' active' : ''}`,
      'aria-pressed': String(inboxView.filter === key),
      onclick: () => {
        inboxView.filter = key;
        inboxView.openKey = null;
        inboxView.menuKey = null;
        loadInbox();
      },
    }, [textNode(`${label} ${counts[key] ?? 0}`)])));
  }

  /** Wiersz wątku: firma, status, nieprzeczytane, ostatnia aktywność. Treść wiadomości dopiero po otwarciu. */
  function threadNode(thread) {
    const open = inboxView.openKey === thread.key;
    const [tone, status] = threadStatus(thread);
    const head = el('button', {
      type: 'button',
      class: 'thread-head',
      'aria-expanded': String(open),
      onclick: () => toggleThread(thread),
    }, [
      el('span', { class: `thread-dot${thread.unread ? ' on' : ''}`, 'aria-hidden': 'true' }),
      el('span', { class: 'thread-main' }, [
        el('span', { class: 'thread-title' }, [
          el('strong', {}, [textNode(thread.company_name ?? `Nieprzypisane: ${thread.from_email}`)]),
          stateTag(tone, status),
        ]),
        el('span', { class: 'thread-snippet' }, [textNode(thread.last_snippet || thread.last_subject)]),
      ]),
      el('span', { class: 'thread-side' }, [
        thread.unread
          ? el('span', { class: 'thread-unread', 'aria-label': `nieprzeczytane: ${thread.unread}` }, [textNode(String(thread.unread))])
          : el('span'),
        el('time', { datetime: thread.last_at }, [textNode(formatDate(thread.last_at))]),
      ]),
    ]);
    const children = [head];
    if (open) children.push(threadBody(thread, loadInbox));
    return el('article', { class: `inbox-thread ${thread.unread ? 'unread' : 'read'}${thread.is_test ? ' is-test' : ''}` }, children);
  }

  function toggleThread(thread) {
    inboxView.openKey = inboxView.openKey === thread.key ? null : thread.key;
    inboxView.menuKey = null;
    loadInbox();
  }

  async function loadThreadEntries(thread) {
    if (thread.unmatched) {
      const { messages } = await api(`/api/inbox/unmatched?from=${encodeURIComponent(thread.from_email)}`);
      return messages.map((message) => ({ ...message, type: 'incoming', at: new Date(message.received_at) }));
    }
    return loadTimeline(thread.company_id);
  }

  /** Konwersacja wątku: od najstarszej do najnowszej, z akcjami wątku pod spodem. */
  function threadBody(thread, onChange) {
    const body = el('div', { class: 'thread-body' }, [el('p', { class: 'muted' }, [textNode('Ładowanie korespondencji…')])]);
    loadThreadEntries(thread)
      .then((entries) => {
        body.replaceChildren(
          threadToolbar(thread, onChange),
          ...(entries.length
            ? entries.map((entry) => entryNode(entry, onChange))
            : [el('p', { class: 'muted' }, [textNode('Brak wiadomości w tym wątku.')])]),
        );
        const unread = entries.filter((entry) => entry.type === 'incoming' && !entry.read_at);
        if (unread.length > 0) markThreadRead(thread, unread).then(onChange);
      })
      .catch((error) => body.replaceChildren(el('p', { class: 'muted' }, [textNode(`Nie udało się pobrać korespondencji: ${error.message}`)])));
    return body;
  }

  function markThreadRead(thread, unreadEntries) {
    return runInboxAction(async () => {
      if (thread.unmatched) {
        await Promise.all(unreadEntries.map((entry) => api(`/api/inbox/${encodeURIComponent(entry.id)}/read`, { method: 'POST', body: '{}' })));
      } else {
        await api(`/api/companies/${encodeURIComponent(thread.company_id)}/inbox/read`, { method: 'POST', body: '{}' });
      }
    });
  }

  function threadToolbar(thread, onChange) {
    const menuOpen = inboxView.menuKey === thread.key;
    const items = [el('button', { type: 'button', role: 'menuitem', class: 'btn-quiet danger', onclick: () => deleteConversation(thread, onChange) }, [textNode('USUŃ KONWERSACJĘ')])];
    if (!thread.unmatched) {
      items.push(el('button', { type: 'button', role: 'menuitem', class: 'btn-quiet', onclick: () => openCompanyFromInbox(thread.company_id) }, [textNode('OTWÓRZ KARTĘ FIRMY')]));
    }
    return el('div', { class: 'thread-toolbar' }, [
      el('button', {
        type: 'button',
        class: 'btn-quiet',
        'aria-expanded': String(menuOpen),
        onclick: () => {
          inboxView.menuKey = menuOpen ? null : thread.key;
          onChange();
        },
      }, [textNode('WIĘCEJ')]),
      ...(menuOpen ? [el('div', { class: 'thread-menu', role: 'menu' }, items)] : []),
    ]);
  }

  function openCompanyFromInbox(companyId) {
    switchTab('companies');
    openCompany(companyId);
  }

  async function loadInbox() {
    try {
      const { unread, threads, counts } = await api(`/api/inbox?filter=${encodeURIComponent(inboxView.filter)}`);
      setInboxCount(unread);
      renderInboxFilters(counts);
      $('inbox-list').replaceChildren(...threads.map(threadNode));
      $('inbox-empty').classList.toggle('hidden', threads.length > 0);
    } catch (error) {
      notify('inbox', error.message, 'error');
    }
  }

  const EDITABLE_FIELDS = [
    { key: 'name', label: 'Nazwa', type: 'text' },
    { key: 'email', label: 'E-mail', type: 'email' },
    { key: 'website', label: 'Strona WWW', type: 'url' },
    { key: 'facebook_url', label: 'Strona FB', type: 'url' },
    { key: 'city', label: 'Miasto', type: 'text' },
    { key: 'postcode', label: 'Kod pocztowy', type: 'text' },
    { key: 'company_number', label: 'Nr rejestrowy', type: 'text' },
  ];

  function editGrid(company, inputs) {
    return el('div', { class: 'edit-grid' }, EDITABLE_FIELDS.map(({ key, label, type }) => {
      const input = el('input', { class: 'edit-input', type, autocomplete: 'off' });
      input.value = company[key] ?? '';
      inputs[key] = input;
      return el('label', { class: 'edit-field' }, [el('span', {}, [document.createTextNode(label)]), input]);
    }));
  }

  function renderDetail(data, editing = false) {
    const { company } = data;
    const readOnly = company.source_code === 'fixture';
    const inputs = {};

    const deleteCompany = async () => {
      if (!window.confirm(`Usunąć firmę „${company.name}” z bazy na stałe?`)) return;
      try {
        await api(`/api/companies/${company.id}/delete`, { method: 'POST', body: JSON.stringify({ confirm_name: company.name }) });
        notify('companies', 'Firma usunięta.', 'ok');
        await loadCompanies();
        $('detail-body').replaceChildren(el('p', { class: 'muted' }, [document.createTextNode('Firma została usunięta.')]));
      } catch (error) {
        notify('companies', error.message, 'error');
      }
    };

    const saveCompany = async () => {
      const values = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value]));
      try {
        await api(`/api/companies/${company.id}/update`, { method: 'POST', body: JSON.stringify(values) });
        notify('companies', 'Zmiany zapisane.', 'ok');
        await loadCompanies();
        await openCompany(company.id);
      } catch (error) {
        notify('companies', error.message, 'error');
      }
    };

    const canEdit = !readOnly && !editing;
    const canSave = !readOnly && editing;

    const actions = el('div', { class: 'actions company-actions' }, [
      el('button', { class: 'btn', type: 'button', disabled: !canEdit, onclick: () => renderDetail(data, true) },
        [document.createTextNode('Edytuj')]),
      el('button', { class: 'btn approve', type: 'button', disabled: !canSave, onclick: saveCompany },
        [document.createTextNode('Zapisz')]),
      ...(readOnly ? [] : [el('button', { class: 'btn reject', type: 'button', onclick: deleteCompany },
        [document.createTextNode('Usuń firmę')])]),
    ]);

    const details = editing
      ? editGrid(company, inputs)
      : el('dl', {}, [
          ...field('E-mail', company.email),
          ...field('Strona', company.website),
          ...field('Strona FB', company.facebook_url),
          ...field('Domena', company.domain),
          ...field('Miasto', company.city),
          ...field('Kod pocztowy', company.postcode),
          ...field('Nr rejestrowy', company.company_number),
          ...field('Źródło', `${company.source_code} / ${company.source_ref}`),
          ...field('Strona — status', WEBSITE_LABEL[company.website_status] ?? company.website_status),
          ...field('Strona — źródło', company.website_source_url),
          ...field('Weryfikacja kontaktu', VERIFICATION_LABEL[company.verification_status] ?? company.verification_status),
          ...field('Wzbogacanie', company.enrichment_status === 'failed' ? `błąd: ${company.enrichment_last_error ?? ''}` : company.enrichment_status),
        ]);

    $('detail-body').replaceChildren(
      el('h3', { style: 'margin:0 0 4px;font-size:18px' }, [document.createTextNode(company.name)]),
      el('p', { style: 'margin:0 0 16px' }, [pill(company.status, STATUS_LABEL[company.status] ?? company.status)]),
      details,
      actions,
      conversationBlock(company.id),
      readOnly
        ? el('p', { class: 'muted' }, [document.createTextNode('Dane testowe (fixture): tylko do odczytu.')])
        : el('span'),
      ...emailsBlock(company, data.emails ?? []),
      el('h3', { style: 'font-size:14px;margin:16px 0 6px' }, [document.createTextNode('Kandydaci stron WWW')]),
      (data.websites ?? []).length
        ? el('ul', { class: 'muted' }, data.websites.map((w) => el('li', {}, [
            safeLink(w.url, w.domain),
            document.createTextNode(` — ${WEBSITE_LABEL[w.confirmation] ?? w.confirmation} (${w.method === 'search_provider' ? 'wyszukiwarka' : 'domena z nazwy'}), pobrano ${formatDate(w.retrieved_at)}`),
          ])))
        : el('p', { class: 'muted' }, [document.createTextNode('Brak potwierdzonej strony.')]),
      el('h3', { style: 'font-size:14px;margin:16px 0 6px' }, [document.createTextNode('Historia zmian kontaktu')]),
      historyBlock(data.contact_history ?? []),
    );
  }

  // ---- Zlecenia wyszukiwania (discovery) ----

  const JOB_STATUS_LABEL = { queued: 'w kolejce', running: 'w toku', completed: 'zakończone', failed: 'błąd', cancelled: 'anulowane' };
  const JOB_REFRESH_MS = 20000;
  const SIC_PATTERN = /^\d{5}$/;
  const MAX_SIC_CODES = 20;
  let jobsTimer = null;

  function parseSicCodes(raw) {
    const codes = [...new Set(raw.split(/[\s,;]+/).filter(Boolean))];
    if (codes.length === 0 || codes.length > MAX_SIC_CODES) {
      throw new Error(`Podaj od 1 do ${MAX_SIC_CODES} kodów SIC.`);
    }
    const invalid = codes.find((code) => !SIC_PATTERN.test(code));
    if (invalid) throw new Error(`Kod SIC „${invalid}” musi mieć dokładnie 5 cyfr.`);
    return codes;
  }

  function formatDate(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleString('pl-PL', { dateStyle: 'short', timeStyle: 'short' });
  }

  function jobLocation(job) {
    const region = job.region_filter ?? 'cała Wielka Brytania';
    return job.location ? `${job.location}, ${region}` : region;
  }

  function progressCell(job) {
    const found = job.created_count ?? 0;
    const percent = Math.min(100, Math.round((found / job.target_count) * 100));
    const span = el('span');
    span.style.width = `${percent}%`;
    const bar = el('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(percent) }, [span]);
    return el('td', { style: 'min-width:140px' }, [
      el('div', {}, [document.createTextNode(`${found} / ${job.target_count}`)]),
      bar,
    ]);
  }

  function renderJobs(items) {
    const body = $('jobs-body');
    body.replaceChildren(
      ...items.map((job) => {
        const statusCell = el('td', {}, [pill(job.status, JOB_STATUS_LABEL[job.status] ?? job.status)]);
        if (job.last_error) {
          statusCell.append(el('div', { class: 'muted', style: 'font-size:12px' }, [document.createTextNode(job.last_error)]));
        }
        return el('tr', {}, [
          el('td', { class: 'muted' }, [document.createTextNode(formatDate(job.created_at))]),
          el('td', {}, [document.createTextNode(job.source_code === 'companies_house' ? 'Companies House' : job.source_code)]),
          el('td', { class: 'muted' }, [document.createTextNode(job.sic_codes.join(', '))]),
          el('td', {}, [document.createTextNode(jobLocation(job))]),
          progressCell(job),
          statusCell,
          el('td', { class: 'num' }, [document.createTextNode(String(job.created_count ?? 0))]),
          el('td', { class: 'num' }, [document.createTextNode(String(job.existing_count ?? 0))]),
        ]);
      }),
    );
    $('jobs-empty').classList.toggle('hidden', items.length > 0);
  }

  async function loadJobs() {
    try {
      const data = await api('/api/discovery/jobs');
      renderJobs(data.items);
    } catch (error) {
      notify('jobs', error.message, 'error');
    }
  }

  async function createJob(event) {
    event.preventDefault();
    const submit = $('job-submit');
    const target = Number($('job-target').value);
    try {
      const sicCodes = parseSicCodes($('job-sic').value);
      if (!Number.isInteger(target) || target < 1 || target > 5000) {
        throw new Error('Liczba firm musi być liczbą całkowitą od 1 do 5000.');
      }
      const city = $('job-city').value.trim();
      const region = $('job-region').value;
      const payload = {
        sic_codes: sicCodes,
        target_count: target,
        ...(city ? { location: city } : {}),
        ...(region ? { region_filter: region } : {}),
      };
      submit.disabled = true;
      await api('/api/discovery/jobs', { method: 'POST', body: JSON.stringify(payload) });
      notify('jobs', 'Zlecenie dodano do kolejki. Harmonogram wykona je w ciągu 15 minut.', 'ok');
      await loadJobs();
    } catch (error) {
      notify('jobs', error.message, 'error');
    } finally {
      submit.disabled = false;
    }
  }

  function startJobsRefresh() {
    stopJobsRefresh();
    jobsTimer = window.setInterval(loadJobs, JOB_REFRESH_MS);
  }

  function stopJobsRefresh() {
    if (jobsTimer !== null) window.clearInterval(jobsTimer);
    jobsTimer = null;
  }

  // ---- Ręczne dodawanie firm ----

  function manualPayload(confirm) {
    const value = (id) => $(id).value.trim();
    return {
      name: value('manual-name'),
      company_number: value('manual-number'),
      website: value('manual-website'),
      facebook: value('manual-facebook'),
      email: value('manual-email'),
      phone: value('manual-phone'),
      postcode: value('manual-postcode'),
      notes: value('manual-notes'),
      confirm,
    };
  }

  function clearDuplicateWarning() {
    $('manual-duplicates').classList.add('hidden');
    $('manual-duplicates').replaceChildren();
    $('manual-confirm').classList.add('hidden');
  }

  function showDuplicateWarning(duplicates, blocked) {
    const items = duplicates.map((item) => {
      const place = [item.email, item.company_number].filter(Boolean).join(' · ');
      const verdict = VERDICT_LABEL[item.verdict] ? ` [${VERDICT_LABEL[item.verdict]}]` : '';
      const text = `${item.name}${place ? ` (${place})` : ''}${verdict} — ${DUPLICATE_REASON[item.match_reason] ?? item.match_reason}; ${SOURCE_LABEL[item.source_code] ?? item.source_code}, ${STATUS_LABEL[item.status] ?? item.status}`;
      return el('li', {}, [document.createTextNode(text)]);
    });
    const heading = blocked
      ? 'Ta firma już jest w bazie. Zapis zablokowany:'
      : 'Podobne firmy są już w bazie. Nic nie zapisano:';
    $('manual-duplicates').replaceChildren(
      el('strong', {}, [document.createTextNode(heading)]),
      ...(items.length > 0 ? [el('ul', {}, items)] : []),
    );
    $('manual-duplicates').classList.remove('hidden');
    // Pewnego duplikatu nie da się zapisać, więc nie pokazujemy przycisku „Zapisz mimo to”.
    $('manual-confirm').classList.toggle('hidden', blocked);
  }

  async function submitManualCompany(confirm) {
    const submit = $('manual-submit');
    const confirmButton = $('manual-confirm');
    if (!$('manual-name').value.trim()) {
      notify('companies', 'Podaj nazwę firmy.', 'error');
      $('manual-name').focus();
      return;
    }
    submit.disabled = true;
    confirmButton.disabled = true;
    const hasEmail = $('manual-email').value.trim() !== '';
    try {
      await api('/api/companies/manual', { method: 'POST', body: JSON.stringify(manualPayload(confirm)) });
      $('manual-form').reset();
      clearDuplicateWarning();
      setManualOpen(false);
      notify(
        'companies',
        hasEmail
          ? 'Firma dodana do bazy jako potwierdzona. Zaproszenie możesz wysłać przyciskiem „Wyślij”.'
          : 'Firma dodana do bazy. Adresu e-mail nie znaleziono, więc kanał e-mail jest niedostępny.',
        'ok',
      );
      await loadCompanies();
    } catch (error) {
      if (error.status === 409 && Array.isArray(error.duplicates)) {
        showDuplicateWarning(error.duplicates, error.data?.error?.code === 'DUPLICATE_BLOCKED');
      } else {
        notify('companies', error.message, 'error');
      }
    } finally {
      submit.disabled = false;
      confirmButton.disabled = false;
    }
  }

  function setManualOpen(open) {
    $('manual-card').classList.toggle('hidden', !open);
    $('add-company-btn').setAttribute('aria-expanded', String(open));
    $('add-company-btn').textContent = open ? '× Zamknij formularz' : '+ Dodaj firmę';
    if (open) {
      setCsvOpen(false);
      $('manual-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
      window.setTimeout(() => $('manual-name').focus(), 250);
    }
  }
  $('add-company-btn').addEventListener('click', () => setManualOpen($('manual-card').classList.contains('hidden')));
  $('manual-close').addEventListener('click', () => setManualOpen(false));

  $('manual-form').addEventListener('submit', (event) => {
    event.preventDefault();
    submitManualCompany(false);
  });
  $('manual-confirm').addEventListener('click', () => submitManualCompany(true));
  $('manual-form').addEventListener('input', clearDuplicateWarning);

  // ---- Import CSV ----
  const CSV_OUTCOME = {
    new: ['approved', 'Nowa, do bazy'],
    possible_duplicate: ['pending', 'Podobna firma'],
    blocked: ['rejected', 'Duplikat, pominięta'],
    invalid: ['rejected', 'Błąd danych'],
    existing: ['source', 'Już zaimportowana'],
  };
  const CSV_TEMPLATE = 'name,email,website,facebook,phone,city,postcode,company_number,industry,notes\r\nExample Cleaning Ltd,info@vexbren.fictional,example.co.uk,facebook.com/examplecleaning,0141 000 0000,Glasgow,G1 1AA,SC900001,Cleaning,\r\n';
  const csvState = { text: null, name: '', headers: [], mapping: null };
  $('csv-template').href = URL.createObjectURL(new Blob(['﻿' + CSV_TEMPLATE], { type: 'text/csv;charset=utf-8' }));

  function setCsvOpen(open) {
    $('csv-card').classList.toggle('hidden', !open);
    $('csv-btn').setAttribute('aria-expanded', String(open));
    if (open) {
      setManualOpen(false);
      $('csv-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  /** UTF-8, a gdy plik z Excela ma polskie/brytyjskie znaki w starym kodowaniu: windows-1250/1252. */
  async function readCsvFile(file) {
    const bytes = await file.arrayBuffer();
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      const text1250 = new TextDecoder('windows-1250').decode(bytes);
      return /[ąćęłńśźżĄĆĘŁŃŚŹŻ]/.test(text1250) ? text1250 : new TextDecoder('windows-1252').decode(bytes);
    }
  }

  function renderCsvResult(data) {
    const counts = $('csv-counts');
    counts.replaceChildren();
    for (const [key, [, label]] of Object.entries(CSV_OUTCOME)) {
      if (!data.counts[key]) continue;
      counts.append(el('span', { class: 'count-chip' }, [document.createTextNode(`${label} `), el('strong', {}, [document.createTextNode(String(data.counts[key]))])]));
    }
    if (data.facebook_filled) {
      const label = data.committed ? 'Uzupełniono Stronę FB' : 'Uzupełni Stronę FB';
      counts.append(el('span', { class: 'count-chip' }, [document.createTextNode(`${label} `), el('strong', {}, [document.createTextNode(String(data.facebook_filled))])]));
    }
    const body = $('csv-rows');
    body.replaceChildren(
      ...data.rows.map((row) => {
        const [kind, label] = CSV_OUTCOME[row.outcome];
        const notes = [...row.messages, ...row.duplicates.map((d) => `${d.name} (${DUPLICATE_REASON[d.match_reason] ?? d.match_reason})`)].join('; ');
        return el('tr', {}, [
          el('td', {}, [document.createTextNode(String(row.line))]),
          el('td', {}, [document.createTextNode(row.name || '—')]),
          el('td', {}, [document.createTextNode(row.email || '—')]),
          el('td', {}, [pill(kind, label)]),
          el('td', { class: 'muted' }, [document.createTextNode(notes)]),
        ]);
      }),
    );
    const savable = data.counts.new + (data.facebook_filled ?? 0) + ($('csv-include-possible').checked ? 0 : data.counts.possible_duplicate);
    $('csv-commit').disabled = data.committed || savable === 0;
    $('csv-result').classList.remove('hidden');
  }

  const MAP_FIELDS = ['name', 'email', 'website', 'facebook', 'phone', 'city', 'postcode', 'company_number', 'industry', 'notes'];
  const MAP_LABEL = { name: 'Nazwa firmy *', email: 'E-mail firmowy', website: 'Strona WWW', facebook: 'Strona FB', phone: 'Telefon', city: 'Miasto', postcode: 'Kod pocztowy', company_number: 'Numer Companies House', industry: 'Branża', notes: 'Notatka' };

  function showCsvError(message) {
    const box = $('csv-error');
    box.textContent = message;
    box.classList.remove('hidden');
  }
  function clearCsvError() {
    $('csv-error').classList.add('hidden');
  }

  /** Buduje listy wyboru kolumn z nagłówków pliku; wybór zapisuje się w csvState.mapping. */
  function renderMapping(headers, mapping) {
    const grid = $('csv-map-grid');
    grid.replaceChildren(
      ...MAP_FIELDS.map((field) => {
        const select = el('select', { dataset: { field } }, [
          el('option', { value: '' }, [document.createTextNode('— nie importuj —')]),
          ...headers.map((header, index) => el('option', { value: String(index) }, [document.createTextNode(`${index + 1}. ${header || '(bez nazwy)'}`)])),
        ]);
        if (mapping[field] !== undefined) select.value = String(mapping[field]);
        select.addEventListener('change', () => csvRequest(false));
        return el('label', {}, [document.createTextNode(MAP_LABEL[field]), select]);
      }),
    );
    $('csv-mapping').classList.remove('hidden');
  }

  /** Dopasowanie z formularza: null = pole nieimportowane. */
  function currentMapping() {
    const mapping = {};
    for (const select of $('csv-map-grid').querySelectorAll('select')) {
      mapping[select.dataset.field] = select.value === '' ? null : Number(select.value);
    }
    return mapping;
  }

  async function csvRequest(commit) {
    if (!csvState.text) return;
    $('csv-commit').disabled = true;
    clearCsvError();
    try {
      const payload = { csv: csvState.text, include_possible: $('csv-include-possible').checked };
      if (csvState.mapping) payload.mapping = currentMapping();
      const data = await api(commit ? '/api/import/companies' : '/api/import/companies/preview', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (!csvState.mapping) {
        csvState.mapping = data.mapping;
        renderMapping(data.headers, data.mapping);
      }
      if (data.needs_mapping) {
        $('csv-result').classList.add('hidden');
        showCsvError('Nie rozpoznano kolumny z nazwą firmy. Wybierz ją w dopasowaniu poniżej.');
        return;
      }
      renderCsvResult(data);
      if (data.unknown_headers?.length) notify('companies', `Pominięte kolumny (nie trafią do bazy): ${data.unknown_headers.join(', ')}`, 'warn');
      if (commit) {
        const filled = data.facebook_filled ? ` Uzupełniono Stronę FB: ${data.facebook_filled}.` : '';
        notify('companies', `Zapisano ${data.saved} firm z pliku ${csvState.name}.${filled} Nic nie zostało wysłane.`, 'ok');
        await loadCompanies();
      }
    } catch (error) {
      showCsvError(error.message);
      $('csv-commit').disabled = false;
    }
  }

  async function pickCsv(file) {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      showCsvError('Plik jest za duży (limit 2 MB).');
      return;
    }
    csvState.text = await readCsvFile(file);
    csvState.name = file.name;
    csvState.mapping = null;
    $('csv-file-label').textContent = `${file.name} — sprawdzam…`;
    await csvRequest(false);
    $('csv-file-label').textContent = `${file.name} (kliknij, aby wybrać inny)`;
  }

  $('csv-btn').addEventListener('click', () => setCsvOpen($('csv-card').classList.contains('hidden')));
  $('csv-close').addEventListener('click', () => setCsvOpen(false));
  $('csv-file').addEventListener('change', (event) => pickCsv(event.target.files[0]));
  $('csv-include-possible').addEventListener('change', () => csvRequest(false));
  $('csv-commit').addEventListener('click', () => csvRequest(true));
  const drop = $('csv-drop');
  drop.addEventListener('dragover', (event) => { event.preventDefault(); drop.classList.add('drag'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
  drop.addEventListener('drop', (event) => {
    event.preventDefault();
    drop.classList.remove('drag');
    pickCsv(event.dataTransfer.files[0]);
  });

  $('job-form').addEventListener('submit', createJob);

  // ---- Zdarzenia ----

  const textNode = (value) => document.createTextNode(String(value ?? ''));
  let currentPreview = null;
  let sendStatus = { enabled: false, blockers: [] };

  async function loadSendStatus() {
    try {
      sendStatus = await api('/api/outreach/send-status');
      $('msg-sending-status').textContent = sendStatus.enabled
        ? 'Włączona · „Wyślij” przy firmie lub AUTO MODE'
        : `wyłączona: ${sendStatus.blockers.map((blocker) => blocker.label).join('; ')}`;
    } catch (error) {
      sendStatus = { enabled: false, blockers: [] };
      $('msg-sending-status').textContent = `nie udało się sprawdzić: ${error.message}`;
    }
    updateSendButton();
  }

  function updateSendButton() {
    const button = $('msg-send-btn');
    const preview = currentPreview;
    const reasons = [];
    if (!preview) reasons.push('wybierz firmę i pokaż podgląd');
    else {
      if (!sendStatus.enabled) reasons.push('wysyłka wyłączona na serwerze');
      if (!preview.company.email) reasons.push('brak adresu e-mail');
      if (!preview.eligibility.eligible) reasons.push(...preview.eligibility.blockers.map((blocker) => blocker.label));
      if (preview.missingSettings.length > 0) reasons.push('brakują ustawienia');
      if (preview.templateDraft) reasons.push('brak aktywnego szablonu');
    }
    button.disabled = reasons.length > 0;
    $('msg-send-hint').textContent = reasons.length > 0 ? `Niedostępne: ${reasons.join(', ')}.` : 'Wyśle wiadomość do adresata podanego w podglądzie.';
  }

  async function sendMessageNow() {
    if (!currentPreview) return;
    const to = currentPreview.company.email;
    if (!window.confirm(`Wysłać ten e-mail do ${to}? Po wysłaniu nie da się go cofnąć.`)) return;
    try {
      const result = await api(`/api/outreach/companies/${encodeURIComponent(currentPreview.company.id)}/send`, {
        method: 'POST',
        body: JSON.stringify({ confirm: true }),
      });
      notify('messages', `Wysłano do ${to}.`, 'ok');
      loadAutoMode();
      currentPreview = null;
      updateSendButton();
    } catch (error) {
      notify('messages', error.message, 'error');
    }
  }

  async function loadMessageCandidates() {
    const select = $('msg-company');
    loadSendStatus();
    try {
      const data = await api('/api/outreach/candidates');
      const options = data.items.map((company) =>
        el('option', { value: company.id }, [textNode(`${company.name} — ${company.email}`)]),
      );
      const previous = select.value;
      select.replaceChildren(...(options.length > 0 ? options : [el('option', { value: '' }, [textNode('Brak firm do wysyłki')])]));
      if (previous && data.items.some((company) => company.id === previous)) select.value = previous;
      if (select.value) showMessagePreview();
    } catch (error) {
      notify('messages', error.message, 'error');
    }
  }

  async function showMessagePreview() {
    const id = $('msg-company').value;
    if (!id) return;
    try {
      currentPreview = await api(`/api/outreach/companies/${encodeURIComponent(id)}/preview`);
      renderMessagePreview(currentPreview);
    } catch (error) {
      notify('messages', error.message, 'error');
    }
  }

  function renderMessagePreview(preview) {
    $('msg-preview-card').classList.remove('hidden');
    $('msg-sender').textContent = `${preview.sender.name} <${preview.sender.address}>`;
    $('msg-reply').textContent = preview.sender.replyTo;
    $('msg-to').textContent = preview.company.email ?? 'brak adresu e-mail';
    $('msg-subject').textContent = preview.email.subject;
    renderEmailCanvas($('msg-frame'), preview.email.html);
    $('msg-text').textContent = preview.email.text;

    const blockers = preview.eligibility.blockers.map((blocker) => pill('rejected', blocker.label));
    $('msg-blockers').replaceChildren(...blockers);
    const missing = [];
    if (preview.missingSettings.length > 0) missing.push(`Brak ustawień do akceptacji: ${preview.missingSettings.join(', ')}.`);
    if (preview.previewOnlyUnsubscribe) missing.push('Link wypisu jest tylko podglądem (brak PUBLIC_API_BASE_URL).');
    if (preview.templateDraft) missing.push('Podgląd treści domyślnej: szablon nie ma jeszcze aktywnej wersji, więc wysyłka jest niemożliwa.');
    $('msg-missing').textContent = missing.join(' ');
    updateSendButton();

  }

  const TEMPLATE_FIELD_IDS = {
    subject: 'tpl-subject',
    greeting: 'tpl-greeting',
    intro: 'tpl-intro',
    benefitsLead: 'tpl-benefitsLead',
    benefits: 'tpl-benefits',
    closing: 'tpl-closing',
    ctaLabel: 'tpl-ctaLabel',
    signOff: 'tpl-signOff',
  };
  const TEMPLATE_FIELD_LABEL = {
    subject: 'Temat',
    greeting: 'Powitanie',
    intro: 'Wstęp',
    benefitsLead: 'Zdanie przed listą',
    benefits: 'Punkty listy',
    closing: 'Zakończenie',
    ctaLabel: 'Tekst przycisku',
    signOff: 'Podpis',
  };
  let templateState = null;
  let templateFormDirty = false;

  function readTemplateForm() {
    const value = (field) => $(TEMPLATE_FIELD_IDS[field]).value;
    return {
      subject: value('subject'),
      greeting: value('greeting'),
      intro: value('intro'),
      benefitsLead: value('benefitsLead'),
      benefits: value('benefits').split('\n').map((line) => line.trim()).filter((line) => line !== ''),
      closing: value('closing'),
      ctaLabel: value('ctaLabel'),
      signOff: value('signOff'),
    };
  }

  function fillTemplateForm(content) {
    for (const [field, id] of Object.entries(TEMPLATE_FIELD_IDS)) {
      $(id).value = field === 'benefits' ? content.benefits.join('\n') : content[field];
    }
    templateFormDirty = false;
  }

  function showTemplateIssues(issues) {
    const box = $('msg-template-issues');
    const lines = issues.map((issue) => `${TEMPLATE_FIELD_LABEL[issue.field] ?? 'Szablon'}: ${issue.message}`);
    box.replaceChildren(...lines.map((line) => el('div', {}, [textNode(line)])));
    box.classList.toggle('hidden', lines.length === 0);
  }

  function renderTemplateState(status) {
    const active = status.active;
    $('msg-template-status').textContent = active
      ? `Wersja ${active.versionNo} · od ${new Date(active.activatedAt).toLocaleDateString('pl-PL')}`
      : 'brak aktywnej wersji – podgląd i wysyłka są niedostępne';
    $('msg-template-head').textContent = status.headVersionNo > 0 ? `wersja ${status.headVersionNo}` : 'brak wersji';
    $('msg-template-missing').textContent = status.missingSettings.length > 0
      ? `Brak ustawień wymaganych do aktywacji: ${status.missingSettings.join(', ')}.`
      : '';

    const items = status.versions.map((version) => {
      const children = [
        el('strong', {}, [textNode(`Wersja ${version.versionNo}`)]),
        pill(version.isActive ? 'approved' : 'pending', version.isActive ? 'aktywna' : 'robocza'),
        el('span', { class: 'muted' }, [textNode(`${new Date(version.createdAt).toLocaleString('pl-PL')} · ${version.createdBy}`)]),
      ];
      if (!version.isActive) {
        const button = el('button', { type: 'button', class: 'btn', dataset: { activate: String(version.versionNo) } }, [textNode('Aktywuj')]);
        button.disabled = !status.canActivate;
        children.push(button);
      }
      return el('li', { style: 'display:flex; gap:10px; align-items:center; flex-wrap:wrap; padding:10px 0; border-bottom:1px solid var(--line, #eee)' }, children);
    });
    $('msg-template-versions').replaceChildren(...items);
  }

  async function loadTemplate() {
    try {
      templateState = await api('/api/outreach/template');
      renderTemplateState(templateState);
      if (!templateFormDirty && templateState.head) fillTemplateForm(templateState.head.content);
    } catch (error) {
      notify('messages', error.message, 'error');
    }
  }

  async function saveTemplateDraft() {
    if (!templateState) return;
    const body = JSON.stringify({ baseVersionNo: templateState.headVersionNo, content: readTemplateForm() });
    try {
      const data = await api('/api/outreach/template/versions', { method: 'POST', body });
      showTemplateIssues([]);
      templateFormDirty = false;
      notify('messages', `Zapisano wersję roboczą ${data.version.versionNo}. Nie obowiązuje, dopóki jej nie aktywujesz.`, 'ok');
      await loadTemplate();
    } catch (error) {
      if (error.status === 422) {
        showTemplateIssues(error.data?.issues ?? []);
        return;
      }
      notify('messages', error.message, 'error');
      await loadTemplate();
    }
  }

  function resetTemplateToActive() {
    if (!templateState?.active) return;
    fillTemplateForm(templateState.active.content);
    templateFormDirty = true;
    showTemplateIssues([]);
  }

  async function activateVersion(versionNo) {
    if (!templateState) return;
    const message = `Aktywować wersję ${versionNo}? Zacznie obowiązywać dla kolejnych wysyłanych zaproszeń.`;
    if (!window.confirm(message)) return;
    const body = JSON.stringify({ versionNo, expectedActiveVersionNo: templateState.active?.versionNo ?? 0 });
    try {
      await api('/api/outreach/template/activate', { method: 'POST', body });
      notify('messages', `Wersja ${versionNo} jest aktywna.`, 'ok');
    } catch (error) {
      notify('messages', error.message, 'error');
    }
    await loadTemplate();
  }

  // ---- Kolejka firm bez e-maila ----

  const QUEUE_STATUS = {
    pending: ['pending', 'szukanie trwa'],
    done: ['approved', 'sprawdzona'],
    skipped: ['rejected', 'duplikat'],
    failed: ['rejected', 'nie znaleziono'],
  };
  const QUEUE_REASON = {
    'nie znaleziono: no_site': 'nie znaleziono oficjalnej strony',
    'nie znaleziono: unconfirmed_site': 'strona niepotwierdzona (brak numeru CH lub nazwy z kodem)',
    'nie znaleziono: no_email': 'strona bez adresu e-mail z tej domeny',
  };

  function queueReason(item) {
    if (!item.enrichment_last_error) return item.enrichment_attempts > 0 ? '—' : 'jeszcze nie sprawdzana';
    return QUEUE_REASON[item.enrichment_last_error] ?? item.enrichment_last_error;
  }

  async function loadQueue() {
    try {
      const data = await api('/api/queue?limit=100');
      const summary = Object.entries(data.by_status).map(([status, n]) => {
        const label = (QUEUE_STATUS[status] ?? [null, status])[1];
        return el('span', { class: 'count-chip' }, [textNode(`${label} `), el('strong', {}, [textNode(String(n))])]);
      });
      $('queue-summary').replaceChildren(el('span', { class: 'count-chip real' }, [textNode('Razem '), el('strong', {}, [textNode(String(data.total))])]), ...summary);
      $('queue-body').replaceChildren(
        ...data.items.map((item) => {
          const [kind, label] = QUEUE_STATUS[item.enrichment_status] ?? ['pending', item.enrichment_status];
          const next = item.enrichment_status === 'pending' ? formatDate(item.enrichment_next_at) : '—';
          return el('tr', {}, [
            el('td', {}, [el('strong', {}, [textNode(item.name)])]),
            el('td', { class: 'muted' }, [textNode(item.company_number ?? '—')]),
            el('td', {}, [pill(kind, label)]),
            el('td', { class: 'num' }, [textNode(String(item.enrichment_attempts))]),
            el('td', { class: 'muted' }, [textNode(next)]),
            el('td', { class: 'muted' }, [textNode(queueReason(item))]),
          ]);
        }),
      );
      $('queue-empty').classList.toggle('hidden', data.total > 0);
    } catch (error) {
      notify('queue', error.message, 'error');
    }
  }

  // ---- E-maile do zatwierdzenia (przegląd propozycji z wyszukiwania bez strony) ----
  function safeHttpLink(url) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null;
    } catch {
      return null;
    }
  }

  async function decideReview(id, decision) {
    try {
      await api(`/api/email-review/${encodeURIComponent(id)}/${decision}`, { method: 'POST', body: JSON.stringify({}) });
      notify('review', decision === 'approve' ? 'Firma zatwierdzona i dodana do bazy.' : 'Propozycja odrzucona.', 'ok');
      await loadReview();
      await loadCompanies();
    } catch (error) {
      notify('review', error.message, 'error');
    }
  }

  async function loadReview() {
    try {
      const data = await api('/api/email-review');
      const rows = data.items.map((item) => {
        const link = safeHttpLink(item.source_url);
        return el('tr', {}, [
          el('td', {}, [el('strong', {}, [textNode(item.name)]), el('span', { class: 'muted' }, [textNode(item.company_number ? ` · ${item.company_number}` : '')])]),
          el('td', { class: 'muted' }, [textNode(item.city ?? '—')]),
          el('td', {}, [textNode(item.email)]),
          el('td', {}, [link ? el('a', { href: link, target: '_blank', rel: 'noopener noreferrer' }, [textNode('otwórz stronę')]) : textNode('—')]),
          el('td', {}, [
            el('button', { class: 'btn approve', type: 'button', onclick: () => decideReview(item.id, 'approve') }, [textNode('Zatwierdź')]),
            textNode(' '),
            el('button', { class: 'btn', type: 'button', onclick: () => decideReview(item.id, 'reject') }, [textNode('Odrzuć')]),
          ]),
        ]);
      });
      $('review-body').replaceChildren(...rows);
      $('review-empty').classList.toggle('hidden', data.items.length > 0);
    } catch (error) {
      notify('review', error.message, 'error');
    }
  }

  function switchTab(name) {
    for (const button of document.querySelectorAll('nav.tabs button')) {
      button.setAttribute('aria-selected', String(button.dataset.tab === name));
    }
    $('view-companies').classList.toggle('hidden', name !== 'companies');
    if (name !== 'companies') setDetailOpen(false);
    $('view-queue').classList.toggle('hidden', name !== 'queue');
    if (name === 'queue') { loadQueue(); loadReview(); }
    $('view-jobs').classList.toggle('hidden', name !== 'jobs');
    $('view-messages').classList.toggle('hidden', name !== 'messages');
    $('view-inbox').classList.toggle('hidden', name !== 'inbox');
    if (name === 'inbox') loadInbox();
    if (name === 'messages') {
      loadMessageCandidates();
      loadTemplate();
    }
    if (name === 'jobs') {
      loadJobs();
      startJobsRefresh();
    } else {
      stopJobsRefresh();
    }
  }

  let searchTimer;
  $('search').addEventListener('input', (event) => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      state.q = event.target.value.trim();
      state.offset = 0;
      loadCompanies();
    }, 250);
  });
  $('status-filter').addEventListener('change', (event) => {
    state.status = event.target.value;
    state.offset = 0;
    loadCompanies();
  });
  $('contact-filter').addEventListener('change', (event) => {
    state.contact = event.target.value;
    state.offset = 0;
    loadCompanies();
  });
  $('source-filter').addEventListener('change', (event) => {
    state.realSource = event.target.value;
    state.source = state.realSource;
    state.offset = 0;
    loadCompanies();
  });
  $('fixture-toggle').addEventListener('change', (event) => {
    setFixtureMode(event.target.checked);
    state.offset = 0;
    loadCompanies();
  });
  $('prev').addEventListener('click', () => {
    state.offset = Math.max(0, state.offset - PAGE_SIZE);
    loadCompanies();
  });
  $('next').addEventListener('click', () => {
    state.offset += PAGE_SIZE;
    loadCompanies();
  });
  for (const button of document.querySelectorAll('nav.tabs button')) {
    button.addEventListener('click', () => switchTab(button.dataset.tab));
  }
  $('detail-close').addEventListener('click', () => setDetailOpen(false));
  $('detail-backdrop').addEventListener('click', () => setDetailOpen(false));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && document.body.classList.contains('detail-open')) setDetailOpen(false);
  });
  $('mail-modal-close').addEventListener('click', closeMailModal);
  $('mail-modal-cancel').addEventListener('click', closeMailModal);
  $('mail-modal').addEventListener('close', () => {
    mailModalRequest += 1;
    mailModalCompany = null;
  });
  $('mail-modal').addEventListener('click', (event) => {
    if (event.target === $('mail-modal')) closeMailModal();
  });
  $('mail-modal-send').addEventListener('click', async () => {
    const company = mailModalCompany;
    if (!company) return;
    closeMailModal();
    await (company.followup_due ? sendReminder(company, null) : sendInvitation(company, null));
  });
  $('msg-preview-btn').addEventListener('click', showMessagePreview);
  $('msg-company').addEventListener('change', showMessagePreview);
  $('msg-send-btn').addEventListener('click', sendMessageNow);
  $('msg-template-form').addEventListener('input', () => {
    templateFormDirty = true;
  });
  $('msg-template-form').addEventListener('submit', (event) => event.preventDefault());
  $('tpl-save-btn').addEventListener('click', saveTemplateDraft);
  $('tpl-reset-btn').addEventListener('click', resetTemplateToActive);
  $('msg-template-versions').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-activate]');
    if (button) activateVersion(Number(button.dataset.activate));
  });

  // ---- AUTO MODE ----

  const AUTO_REFRESH_MS = 30000;
  let autoState = null;

  function renderAutoMode(stateData) {
    autoState = stateData;
    const button = $('auto-mode-btn');
    button.setAttribute('aria-pressed', String(stateData.enabled));
    const blocked = stateData.blockers.length > 0;
    let sub;
    if (blocked) sub = `zablokowany: ${stateData.blockers.map((blocker) => blocker.label).join('; ')}`;
    else if (stateData.enabled && stateData.remaining === 0) sub = `WŁ · wszystkie firmy mają zaproszenie · dziś ${stateData.sentToday}`;
    else if (stateData.enabled && stateData.sentToday >= stateData.dailyLimit) sub = `WŁ · limit dzienny ${stateData.dailyLimit} osiągnięty, wznowi jutro`;
    else if (stateData.enabled) sub = `WŁ · wysyła co ${stateData.intervalSeconds} s · dziś ${stateData.sentToday}/${stateData.dailyLimit} · czeka ${stateData.remaining}`;
    else sub = `WYŁ · spółki do wysłania: ${stateData.remaining} · tylko ręcznie: ${stateData.manualOnly}`;
    $('auto-mode-sub').textContent = sub;
    renderFollowup(stateData.followup);
    button.title = stateData.enabled
      ? 'AUTO MODE włączony: kliknij, aby zatrzymać automatyczną wysyłkę'
      : 'AUTO MODE wyłączony: kliknij, aby automatycznie wysłać zaproszenia do wszystkich firm z bazy';
  }

  async function loadAutoMode() {
    try {
      renderAutoMode(await api('/api/outreach/auto'));
    } catch (error) {
      $('auto-mode-sub').textContent = `nie udało się sprawdzić: ${error.message}`;
    }
  }

  async function toggleAutoMode() {
    const button = $('auto-mode-btn');
    const enable = !(autoState?.enabled ?? false);
    const question = enable
      ? `Włączyć AUTO MODE?\nZaproszenia zostaną wysłane automatycznie do ${autoState?.remaining ?? 0} spółek (każda dostaje jedno), po jednej co ${autoState?.intervalSeconds ?? 90} s, najwyżej ${autoState?.dailyLimit ?? 50} dziennie. Nowe spółki też dostaną zaproszenie. Pozostałe firmy (${autoState?.manualOnly ?? 0}) tylko ręcznie.`
      : 'Wyłączyć AUTO MODE? Automatyczna wysyłka zatrzyma się.';
    if (!window.confirm(question)) return;
    button.setAttribute('aria-busy', 'true');
    try {
      renderAutoMode(await api('/api/outreach/auto', { method: 'POST', body: JSON.stringify({ enabled: enable, confirm: true }) }));
      notify('companies', enable ? 'AUTO MODE włączony. Wysyłka ruszy w ciągu kilkudziesięciu sekund.' : 'AUTO MODE wyłączony.', 'ok');
    } catch (error) {
      const reasons = Array.isArray(error.data?.blockers) && error.data.blockers.length > 0
        ? ` (${error.data.blockers.map((blocker) => blocker.label).join('; ')})`
        : '';
      notify('companies', `${error.message}${reasons}`, 'error');
    } finally {
      button.removeAttribute('aria-busy');
    }
  }

  function renderFollowup(followup) {
    const auto = !followup.inboxConnected
      ? 'AUTO: niedostępne, brak poczty ze skrzynki info@ od 7 dni'
      : followup.enabled
        ? `AUTO: włączone · należy się teraz: ${followup.due}${autoState?.enabled ? '' : ' · ruszy po włączeniu AUTO MODE'}`
        : `AUTO: wyłączone · należy się teraz: ${followup.due}`;
    $('msg-followup-status').textContent = `Ręcznie: przycisk „Przypomnij” przy firmie · ${auto}`;
    const button = $('followup-toggle-btn');
    button.textContent = followup.enabled ? 'Wyłącz w AUTO' : 'Włącz w AUTO';
    button.disabled = !followup.enabled && !followup.inboxConnected;
  }

  async function toggleFollowup() {
    const enable = !(autoState?.followup.enabled ?? false);
    const question = enable
      ? `Włączyć przypomnienia?\nSpółka, która nie odpowie przez ${autoState?.followup.delayDays ?? 7} dni, dostanie jedno przypomnienie (tylko przy włączonym AUTO MODE).`
      : 'Wyłączyć przypomnienia?';
    if (!window.confirm(question)) return;
    try {
      renderAutoMode(await api('/api/outreach/followup', { method: 'POST', body: JSON.stringify({ enabled: enable, confirm: true }) }));
    } catch (error) {
      notify('messages', error.message, 'error');
    }
  }

  /** Podgląd przypomnienia dla firmy wybranej w zakładce, w tym samym oknie co podgląd zaproszenia. */
  async function previewFollowup() {
    const id = $('msg-company').value;
    if (!id) {
      notify('messages', 'Najpierw wybierz firmę do podglądu.', 'error');
      return;
    }
    try {
      const preview = await api(`/api/outreach/companies/${encodeURIComponent(id)}/followup-preview`);
      mailModalRequest += 1;
      mailModalCompany = null;
      $('mail-modal-title').textContent = preview.company.name;
      $('mail-modal-meta').textContent = `Przypomnienie · Temat: ${preview.email.subject}`;
      $('mail-modal-state').textContent = '';
      $('mail-modal-note').textContent = 'Tylko podgląd. Nic nie zostało wysłane.';
      $('mail-modal-send').hidden = true;
      renderEmailCanvas($('mail-modal-frame'), preview.email.html);
      if (!$('mail-modal').open) $('mail-modal').showModal();
    } catch (error) {
      notify('messages', error.message, 'error');
    }
  }

  $('followup-toggle-btn').addEventListener('click', toggleFollowup);
  $('followup-preview-btn').addEventListener('click', previewFollowup);
  $('auto-mode-btn').addEventListener('click', toggleAutoMode);
  window.setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    loadAutoMode();
    if (autoState?.enabled && !$('view-companies').classList.contains('hidden')) loadCompanies();
  }, AUTO_REFRESH_MS);

  $('inbox-refresh').addEventListener('click', loadInbox);
  window.setInterval(refreshInboxCount, 60000);
  refreshInboxCount();

  loadCompanies();
  loadAutoMode();
})();
