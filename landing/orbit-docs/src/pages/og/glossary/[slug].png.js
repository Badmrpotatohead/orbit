import { entries } from '../../../lib/public-content.js';
import { pngResponse, renderOgImage } from '../../../lib/og-image.js';

export function getStaticPaths() {
  return entries.map((entry) => ({ params: { slug: entry.slug }, props: { entry } }));
}

export async function GET({ props }) {
  const { entry } = props;
  return pngResponse(
    await renderOgImage({ kicker: 'Glossary', title: entry.term, footer: entry.category || '' })
  );
}
