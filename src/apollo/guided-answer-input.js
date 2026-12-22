function textFromPart(part) {
  if (typeof part === 'string') return part;
  if (!part || typeof part !== 'object') return '';
  return part.text || part.content || '';
}

export function apolloUserMessageText(message) {
  if (!message || typeof message !== 'object') return '';
  if (message.role !== 'user') return '';
  if (message._hidden === true || message._synthetic === true) return '';
  let text = '';
  if (Array.isArray(message.parts)) {
    text = message.parts.map(textFromPart).filter(Boolean).join('\n').trim();
  } else if (Array.isArray(message.content)) {
    text = message.content.map(textFromPart).filter(Boolean).join('\n').trim();
  } else {
    text = String(message.content || message.text || '').trim();
  }
  return /^\[(?:ACTION|CTA_RESPONSE|MILESTONE):/i.test(text) ? '' : text;
}

export function latestApolloUserAnswerText(messages = []) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const text = apolloUserMessageText(messages[i]);
    if (text) return text;
  }
  return '';
}
