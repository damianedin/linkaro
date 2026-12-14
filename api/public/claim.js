// Publiczna strona Claim: bezpłatne przejęcie profilu. Weryfikacja ręczna (bez kodów e-mail). Tylko textContent – bez HTML z danych.
(function () {
  const $ = (id) => document.getElementById(id);
  const companyId = new URLSearchParams(location.search).get('c') || '';
  const valid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(companyId);
  const unavailable = (text) => {
    $('company').textContent = text;
    $('city').textContent = '';
    $('form-card').hidden = true;
  };
  if (!valid) { unavailable('This claim link is not valid.'); return; }

  fetch(`/api/claims/company/${companyId}`, { headers: { Accept: 'application/json' } })
    .then((response) => (response.ok ? response.json() : Promise.reject(response.status)))
    .then((company) => { $('company').textContent = company.name; $('city').textContent = company.city || ''; })
    .catch((status) => unavailable(status === 429 ? 'Too many requests. Please try again later.' : 'We could not find this business profile.'));

  $('claim-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const status = $('status');
    status.className = 'status';
    const name = $('name').value.trim();
    const email = $('email').value.trim();
    if (name.length < 2) { status.textContent = 'Please enter your name.'; status.className = 'status err'; return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { status.textContent = 'Please enter a valid email address.'; status.className = 'status err'; return; }
    if (!$('consent').checked) { status.textContent = 'Please confirm you are authorised to act for this business.'; status.className = 'status err'; return; }
    const button = $('submit');
    button.disabled = true;
    status.textContent = 'Sending…';
    try {
      const body = { company_id: companyId, name, email, method: $('method').value, consent: true };
      const role = $('role').value.trim();
      if (role) body.role = role;
      const trap = $('website_url').value;
      if (trap) body.website_url = trap;
      const response = await fetch('/api/claims', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
      if (response.status === 429) throw new Error('Too many attempts. Please try again later.');
      if (!response.ok) throw new Error('We could not send your claim. Please try again later.');
      $('claim-form').replaceChildren(Object.assign(document.createElement('p'), { className: 'status ok', textContent: 'Thank you. We have received your claim and will check it by hand. We will reply by email.' }));
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : 'Something went wrong.';
      status.className = 'status err';
      button.disabled = false;
    }
  });
})();
