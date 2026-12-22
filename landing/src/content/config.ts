import { defineCollection, z } from 'astro:content';

const blog = defineCollection({
  type: 'content',
  schema: z.object({
    title: z.string(),
    publishedAt: z.coerce.date(),
    excerpt: z.string(),
    author: z.string().default('Chris Rupp'),
    ogImage: z.string().optional(),
    youtubeId: z.string().regex(/^[A-Za-z0-9_-]{11}$/).optional(),
    youtubeUploadDate: z.coerce.date().optional(),
  }),
});

export const collections = { blog };
