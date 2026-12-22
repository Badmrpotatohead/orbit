// Schema.org JSON-LD for the marketing pages. Search engines and AI answer
// engines read this to know what Orbit is, who makes it, and which questions a
// page answers. Every value here must match what the page itself says.

const SITE = 'https://www.orbitdev.app';

export const ORGANIZATION = {
  '@type': 'Organization',
  '@id': `${SITE}/#organization`,
  name: 'Sivants',
  legalName: 'Sivants LLC',
  url: 'https://sivants.com',
  logo: `${SITE}/apple-touch-icon.png`,
};

export function softwareApplication(description: string) {
  return {
    '@type': 'SoftwareApplication',
    '@id': `${SITE}/#app`,
    name: 'Orbit',
    alternateName: 'Orbit by Sivants',
    url: `${SITE}/`,
    description,
    image: `${SITE}/og-default.png`,
    applicationCategory: 'DeveloperApplication',
    operatingSystem: 'Windows, macOS, Linux (Ubuntu)',
    downloadUrl: `${SITE}/install`,
    license: 'https://www.gnu.org/licenses/agpl-3.0.html',
    sameAs: 'https://github.com/Badmrpotatohead/orbit',
    // Mirrors /pricing: Orbit is free while it's in alpha; paid hosted services follow.
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'USD',
      description: 'Free and open source. Hosted services are free while Orbit is in alpha.',
    },
    publisher: { '@id': ORGANIZATION['@id'] },
  };
}

export const WEBSITE = {
  '@type': 'WebSite',
  '@id': `${SITE}/#website`,
  name: 'Orbit',
  url: `${SITE}/`,
  publisher: { '@id': ORGANIZATION['@id'] },
};

export function faqPage(faqs: { q: string; a: string }[]) {
  return {
    '@type': 'FAQPage',
    mainEntity: faqs.map(({ q, a }) => ({
      '@type': 'Question',
      name: q,
      acceptedAnswer: { '@type': 'Answer', text: a },
    })),
  };
}

export function webPage(name: string, url: string, dates: { published?: string; updated?: string } = {}) {
  return {
    '@type': 'WebPage', name, url,
    datePublished: dates.published, dateModified: dates.updated,
    isPartOf: { '@id': WEBSITE['@id'] },
  };
}

/** Serialize a @graph for a <script type="application/ld+json"> body. */
export function jsonLd(...nodes: object[]): string {
  return JSON.stringify({ '@context': 'https://schema.org', '@graph': nodes }).replace(/</g, '\\u003c');
}
