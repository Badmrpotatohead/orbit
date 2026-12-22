import { PostHog } from 'posthog-node';

let posthogClient: PostHog | null = null;

export function getPostHogServer(): PostHog | null {
  const projectToken = import.meta.env.POSTHOG_PROJECT_TOKEN;
  const posthogHost = import.meta.env.POSTHOG_HOST;

  if (!projectToken) {
    if (import.meta.env.DEV) {
      throw new Error('POSTHOG_PROJECT_TOKEN variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once POSTHOG_PROJECT_TOKEN is configured');
    }
    return null;
  }

  if (!posthogHost) {
    if (import.meta.env.DEV) {
      throw new Error('POSTHOG_HOST variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once POSTHOG_HOST is configured');
    }
    return null;
  }

  if (!posthogClient) {
    posthogClient = new PostHog(projectToken, {
      host: posthogHost,
      flushAt: 1,
      flushInterval: 0,
      enableExceptionAutocapture: true,
    });
  }

  return posthogClient;
}

export async function shutdownPostHog(): Promise<void> {
  if (!posthogClient) return;
  await posthogClient.shutdown();
  posthogClient = null;
}
