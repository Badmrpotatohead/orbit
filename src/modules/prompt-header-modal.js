import { validatePromptHeader, repairPromptHeader } from '../prompt-contract.js';

// Resolve with repaired text only after all answers; cancellation never edits the composer.
export function completePromptHeader(content, project, { document: doc = document } = {}) {
  const check = validatePromptHeader(content);
  if (check.valid) return Promise.resolve(content);
  if (!check.missing.length) return Promise.resolve(repairPromptHeader(content));
  return new Promise(resolve => {
    const previousFocus = doc.activeElement;
    const dialog = doc.createElement('dialog');
    dialog.className = 'prompt-header-modal';
    dialog.setAttribute('aria-labelledby', 'prompt-header-heading');
    const heading = doc.createElement('h2');
    heading.id = 'prompt-header-heading';
    heading.textContent = 'Complete your prompt';
    dialog.append(heading);
    const hint = doc.createElement('p');
    hint.textContent = 'Answer the missing parts to queue this prompt automatically.';
    dialog.append(hint);
    const answers = { project };
    const pending = new Set(check.missing);
    const finish = value => {
      dialog.close();
      dialog.remove();
      previousFocus?.focus();
      resolve(value);
    };
    const answer = (part, value, section) => {
      answers[part] = value;
      pending.delete(part);
      section.remove();
      if (!pending.size) finish(repairPromptHeader(content, answers));
      else dialog.querySelector('input, button')?.focus();
    };
    for (const part of check.missing) {
      const section = doc.createElement('fieldset');
      const legend = doc.createElement('legend');
      legend.textContent = { title: 'Title', complexity: 'Complexity', audit: 'Audit' }[part];
      section.append(legend);
      if (part === 'title') {
        const input = doc.createElement('input');
        input.type = 'text';
        input.setAttribute('aria-label', 'Prompt title');
        input.placeholder = 'What should this prompt accomplish?';
        const accept = () => {
          if (input.value.trim()) answer(part, input.value.trim(), section);
          else input.focus();
        };
        input.addEventListener('keydown', event => {
          if (event.key === 'Enter') { event.preventDefault(); accept(); }
        });
        const button = doc.createElement('button');
        button.type = 'button';
        button.textContent = 'Use title';
        button.addEventListener('click', accept);
        section.append(input, button);
      } else {
        const values = part === 'audit' ? ['true', 'false'] : ['low', 'medium', 'high', 'ludicrous', 'local'];
        for (const value of values) {
          const button = doc.createElement('button');
          button.type = 'button';
          button.textContent = part === 'audit' ? `Audit: ${value}` : value;
          button.addEventListener('click', () => answer(part, value, section));
          section.append(button);
        }
      }
      dialog.append(section);
    }
    const cancel = doc.createElement('button');
    cancel.type = 'button';
    cancel.className = 'prompt-header-cancel';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => finish(null));
    dialog.addEventListener('cancel', event => { event.preventDefault(); finish(null); });
    dialog.append(cancel);
    doc.body.append(dialog);
    dialog.showModal();
    dialog.querySelector('input, button')?.focus();
  });
}

if (typeof window !== 'undefined') window.completePromptHeader = completePromptHeader;
