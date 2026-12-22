// All /start copy, including shared signup states. Rename these two values here.
export const productName = 'Orbit';
export const companyName = 'Sivants';
export const sourceUrl = 'https://github.com/Badmrpotatohead/orbit';
export const signupCopy = {
  mobileIntro: `${productName} runs on your computer. Get the download link and occasional updates by email.`,
  emailIntro: 'Prefer email? Get the download link and occasional updates. Optional.',
  email: 'Email address', placeholder: 'you@yourdomain.com', submit: 'Email me the link',
  mobileSubmit: 'Email me the download link', sending: 'Sending...',
  source: 'View the source on GitHub',
  windows: 'Download for Windows', mac: 'Download for Apple Silicon Mac',
  other: 'Other platforms:', macAlternative: 'Apple Silicon Mac', windowsAlternative: 'Windows',
  releases: 'All releases and checksums', versionPrefix: ' · v',
  mobileNote: 'You can run the whole thing from your phone once it is installed.',
  noScript: 'On a phone, open',
  installLink: 'orbitdev.app/install', onComputer: 'on your computer.',
  invalid: 'Enter a valid email address.', limited: 'Too many tries in a row. Give it a minute and try again.',
  sendError: 'Could not send the email. Try again.', networkError: 'Could not reach the server. Try again.',
  active: `You already have an ${productName} account. Download it and sign in with the same email.`,
  requested: `Check your inbox for the download link. You can also download ${productName} right here.`,
  mobileActive: `Open ${productName} on your computer and sign in with the same email.`,
  mobileRequested: 'Check your inbox, then open the download link on your computer.',
};
export const startCopy = {
  title: `Start with ${productName} | ${companyName}`,
  brand: productName, home: `${productName} home`, byline: `by ${companyName}`,
  headline: `You're building with AI agents. ${productName} keeps track of what they actually did.`,
  sub: `Tell Apollo what's wrong in plain words, it writes the prompt. The work waits in a queue, nothing lands until you approve it, and ${productName} checks git to see what really shipped, not what the agent says it did. Free and open source.`,
  bullets: ['One project memory every agent reads, whatever the model.', 'Approve work from your phone.', 'Works with AI coding tools like Claude Code, Codex and Gemini on Windows and macOS. Windows includes Ubuntu.'],
  cta: 'Free and open source', ctaNote: 'Choose your download. Everything is free while in alpha.',
  learn: 'New to this? Start with the free Learning Atlas',
  lessons: [
    { label: 'What can Claude do?', url: 'https://www.orbitdev.app/docs/atlas/claude-capability-ladder/' },
    { label: 'Put your first site online', url: 'https://www.orbitdev.app/docs/atlas/frontend-edge-deploy/' },
    { label: 'Choose an AI coding tool', url: 'https://www.orbitdev.app/docs/atlas/coding-harness-landscape/' },
  ],
  blog: 'Read the blog', terms: 'Terms', privacy: 'Privacy', newHere: 'New here?',
};
