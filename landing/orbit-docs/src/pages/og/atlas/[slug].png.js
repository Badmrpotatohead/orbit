import { paths } from '../../../lib/public-content.js';
import { pngResponse, renderOgImage } from '../../../lib/og-image.js';

export function getStaticPaths() {
  return paths.map((path) => ({ params: { slug: path.slug }, props: { path } }));
}

export async function GET({ props }) {
  const { path } = props;
  return pngResponse(
    await renderOgImage({
      kicker: 'Learning Atlas',
      title: path.title,
      footer: `${path.steps.length}-step learning path`,
    })
  );
}
