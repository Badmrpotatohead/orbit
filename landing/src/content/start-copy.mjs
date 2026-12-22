// All /start copy, including shared signup states. Rename these two values here.
export const productName = 'Orbit';
export const companyName = 'Sivants';
export const signupCopy = {
  mobileIntro: `${productName} runs on your computer. Email me the download link.`,
  email: 'Email address', placeholder: 'you@yourdomain.com', submit: 'Get my code',
  mobileSubmit: 'Email me the download link', sending: 'Sending...',
  inviteCode: 'Your invite code', copy: 'Copy code', copied: 'Copied', copyFallback: 'Select and copy the code',
  saveCode: `Save this code. Paste it in ${productName} after signing in with GitHub or Google.`,
  windows: 'Download for Windows', mac: 'Download for Apple Silicon Mac',
  other: 'Other platforms:', macAlternative: 'Apple Silicon Mac', windowsAlternative: 'Windows',
  releases: 'All releases and checksums', versionPrefix: ' · v',
  mobileNote: 'You can run the whole thing from your phone once it is installed.',
  noScript: 'Enable JavaScript to request your invite code and choose the right download for your device. On a phone, open',
  installLink: 'orbitdev.app/install', onComputer: 'on your computer.',
  invalid: 'Enter a valid email address.', limited: 'Too many tries in a row. Give it a minute and try again.',
  sendError: 'Could not send your code. Try again.', networkError: 'Could not reach the server. Try again.',
  ready: 'Your code is ready. We also emailed a backup copy with the download link.',
  active: `You already have an ${productName} account. Download it and sign in with the same email.`,
  requested: `Your invite was requested. Use the code in your email to sign in. You can download ${productName} now.`,
  mobileActive: `Open ${productName} on your computer and sign in with the same email.`,
  mobileRequested: 'Your invite was requested by email. Open the download link on your computer. Keep your invite code for sign-in.',
};
export const startCopy = {
  title: `Start with ${productName} | ${companyName}`,
  brand: productName, home: `${productName} home`, byline: `by ${companyName}`,
  headline: `You're building with AI agents. ${productName} keeps track of what they actually did.`,
  sub: `Tell Apollo what's wrong in plain words, it writes the prompt. The work waits in a queue, nothing lands until you approve it, and ${productName} checks git to see what really shipped, not what the agent says it did. Free while in alpha.`,
  bullets: ['One project memory every agent reads, whatever the model.', 'Approve work from your phone.', 'Works with AI coding tools like Claude Code, Codex and Gemini on Windows and macOS. Windows includes Ubuntu.'],
  cta: 'Free while in alpha', ctaNote: 'Get your invite code and choose your download.',
  learn: 'New to this? Start with the free Learning Atlas',
  lessons: [
    { label: 'What can Claude do?', url: 'https://www.orbitdev.app/docs/atlas/claude-capability-ladder/' },
    { label: 'Put your first site online', url: 'https://www.orbitdev.app/docs/atlas/frontend-edge-deploy/' },
    { label: 'Choose an AI coding tool', url: 'https://www.orbitdev.app/docs/atlas/coding-harness-landscape/' },
  ],
  blog: 'Read the blog', terms: 'Terms', privacy: 'Privacy', newHere: 'New here?',
};
