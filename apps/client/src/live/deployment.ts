/**
 * Where the live build runs, inlined at export time from `EXPO_PUBLIC_CRYPTOCHAT_DEPLOYMENT`.
 * `hosted` changes wording only: what the person is told about the service and where codes go.
 * It changes no behaviour and adds no claim about security, which stays unreviewed.
 */
export const hosted = process.env.EXPO_PUBLIC_CRYPTOCHAT_DEPLOYMENT === 'hosted';

export const wording = hosted
  ? {
      build: 'Test build',
      notice: 'Security not independently reviewed. Use invented names and text.',
      short: 'Test build · Security not independently reviewed · Use invented text.',
      service: 'the service',
      Service: 'The service',
    }
  : {
      build: 'Local development build',
      notice: 'Security is unproven. Use invented names and text.',
      short: 'Local development build · Security unproven · Use invented text.',
      service: 'the local service',
      Service: 'The local service',
    };
