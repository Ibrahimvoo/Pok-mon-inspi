'use strict';
let csrf = '';
const $ = s => document.querySelector(s);
const msg = t => { $('#msg').textContent = t || ''; };

async function api(method, url, body) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (csrf) headers['X-CSRF-Token'] = csrf;
  const r = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'Erreur');
  return data;
}

async function refresh() {
  try {
    const me = await api('GET', '/api/me');
    csrf = me.csrf;
    $('#who').textContent = me.username; // textContent : jamais d'injection HTML
    $('#auth').hidden = true; $('#app').hidden = false;
    renderNotes(await api('GET', '/api/notes'));
  } catch {
    csrf = '';
    $('#auth').hidden = false; $('#app').hidden = true;
  }
}

function renderNotes(notes) {
  const ul = $('#notes'); ul.replaceChildren();
  for (const n of notes) {
    const li = document.createElement('li');
    const span = document.createElement('span'); span.textContent = n.text;
    const del = document.createElement('button'); del.className = 'ghost'; del.textContent = 'Supprimer';
    del.addEventListener('click', async () => {
      try { await api('DELETE', '/api/notes/' + encodeURIComponent(n.id)); refresh(); } catch (e) { msg(e.message); }
    });
    li.append(span, del); ul.append(li);
  }
}

$('#authForm').addEventListener('submit', async e => {
  e.preventDefault();
  const f = new FormData(e.target);
  const creds = { username: f.get('username'), password: f.get('password') };
  try {
    if (e.submitter?.dataset.action === 'register') { await api('POST', '/api/register', creds); msg('Compte créé.'); }
    await api('POST', '/api/login', creds);
    e.target.reset(); msg(''); refresh();
  } catch (err) { msg(err.message); }
});

$('#noteForm').addEventListener('submit', async e => {
  e.preventDefault();
  try { await api('POST', '/api/notes', { text: new FormData(e.target).get('text') }); e.target.reset(); refresh(); }
  catch (err) { msg(err.message); }
});

$('#logout').addEventListener('click', async () => { try { await api('POST', '/api/logout'); } finally { refresh(); } });
refresh();
