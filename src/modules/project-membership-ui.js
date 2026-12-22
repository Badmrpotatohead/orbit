const labels = Object.freeze({ reserveNumbers: 'Reserve numbers', queue: 'Queue', run: 'Run', commit: 'Commit', push: 'Push', deploy: 'Deploy' });

/**
 * Project Settings adapter. Uses the existing pw-settings primitives and token
 * styles in both themes. The host supplies a credentialed membership API and
 * an already verified shared project identity; no account credentials enter DOM.
 */
export function mountProjectMembershipPanel({ root, projectId, owner = false, request, document = root.ownerDocument }) {
  let disposed = false;
  let generation = 0;
  let busy = false;
  let lastCode = '';
  const node = (tag, className, copy) => {
    const el = document.createElement(tag);
    el.className = className;
    if (copy != null) el.textContent = copy;
    return el;
  };
  function capabilityCopy(flags) {
    return Object.entries(labels).map(([key, label]) => `${label}: ${flags?.[key] === true ? 'allowed' : 'denied'}`).join(' · ');
  }
  const heading = node('h3', '', owner ? 'Project members' : 'Project invitations');
  const message = node('p', 'pw-settings-help');
  message.setAttribute('role', 'status');
  message.setAttribute('aria-live', 'polite');
  const contents = node('div', 'pw-settings-card');
  const actions = node('div', 'pw-settings-card');
  const list = node('div', 'pw-settings-card');
  const section = node('section', 'pw-settings-section');
  const sectionHead = node('div', 'pw-settings-section-head');
  sectionHead.append(heading);
  section.append(sectionHead, contents, actions, message, list);
  root.replaceChildren(section);
  function button(copy, fn) {
    const el = node('button', 'pw-settings-reset-link', copy);
    el.type = 'button';
    el.addEventListener('click', () => { void perform(fn); });
    return el;
  }
  async function perform(fn) {
    if (busy || disposed) return;
    busy = true;
    section.setAttribute('aria-busy', 'true');
    for (const el of section.querySelectorAll('button')) el.disabled = true;
    message.textContent = '';
    try { await fn(); await refresh(); }
    catch (error) { if (!disposed) message.textContent = error.message || 'Project membership is unavailable.'; }
    finally {
      busy = false;
      if (!disposed) {
        section.setAttribute('aria-busy', 'false');
        for (const el of section.querySelectorAll('button')) el.disabled = false;
      }
    }
  }
  const email = node('input', 'pw-settings-input');
  email.type = 'email';
  email.placeholder = 'collaborator@example.com';
  email.setAttribute('aria-label', 'Invitation email');
  const lifetime = node('input', 'pw-settings-input');
  lifetime.type = 'number'; lifetime.min = '1'; lifetime.value = '7';
  lifetime.setAttribute('aria-label', 'Invitation validity in days');
  if (owner) {
    const form = node('form', '');
    const help = node('p', 'pw-settings-help', 'Reserve numbers, queue, run, commit and push are allowed. Deploy is denied. Create a code to share personally; Orbit sends no email or message.');
    const create = button('Create invitation', createInvitation);
    form.addEventListener('submit', event => { event.preventDefault(); void perform(createInvitation); });
    form.append(email, node('p', 'pw-settings-help', 'Invitation validity in days'), lifetime, create, help);
    contents.append(form);
  } else contents.append(node('p', 'pw-settings-help', 'Accept invitations while signed in to the account with the invited email.'));
  async function createInvitation() {
    const days = Number(lifetime.value);
    if (!email.checkValidity() || !email.value.trim() || !Number.isSafeInteger(days) || days < 1) throw new Error('Enter a valid email and a positive whole number of days.');
    const invitation = await request('invite', { projectId, email: email.value.trim(), expiresAt: Date.now() + days * 86_400_000 });
    lastCode = invitation.code;
    if (!disposed) {
      actions.replaceChildren(node('p', 'pw-settings-help', 'Invitation code — share it personally. No message was sent.'));
      const output = node('input', 'pw-settings-input');
      output.readOnly = true; output.value = lastCode;
      output.setAttribute('aria-label', 'Invitation code');
      actions.append(output);
    }
  }
  async function refresh() {
    if (disposed) return;
    const current = ++generation;
    const result = await request(owner ? 'list' : 'pending', owner ? { projectId } : {});
    if (disposed || current !== generation) return;
    list.replaceChildren();
    for (const member of result.members || []) {
      const row = node('div', 'pw-settings-card');
      row.append(node('p', 'pw-settings-label', member.accountId), node('p', 'pw-settings-help', capabilityCopy(member.capabilities)));
      row.append(member.revoked ? node('p', 'pw-settings-help', 'Revoked')
        : button('Revoke member', () => request('revoke', { projectId, accountId: member.accountId })));
      list.append(row);
    }
    for (const invite of result.invitations || []) {
      const row = node('div', 'pw-settings-card');
      row.append(node('p', 'pw-settings-label', `${invite.email} · ${invite.status}`),
        node('p', 'pw-settings-help', invite.projectId || projectId),
        node('p', 'pw-settings-help', capabilityCopy(invite.capabilities)));
      if (invite.status === 'pending') {
        if (owner) row.append(button('Revoke invitation', () => request('revoke', { projectId, inviteId: invite.id })));
        else row.append(button('Accept', () => request('accept', { inviteId: invite.id })), button('Decline', () => request('decline', { inviteId: invite.id })));
      }
      list.append(row);
    }
    if (!list.childNodes.length) list.append(node('p', 'pw-settings-help', owner ? 'No invitations or members yet.' : 'No pending invitations.'));
  }
  void perform(async () => {});
  return { refresh, dispose() { disposed = true; generation++; lastCode = ''; root.replaceChildren(); } };
}
