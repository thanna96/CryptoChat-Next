/**
 * Where the live build runs, inlined at export time from `EXPO_PUBLIC_CRYPTOCHAT_DEPLOYMENT`.
 * `hosted` changes wording only: what the person is told about the service and where codes go.
 * It changes no behaviour and adds no claim about security, which stays unreviewed.
 */
export const hosted = process.env.EXPO_PUBLIC_CRYPTOCHAT_DEPLOYMENT === 'hosted';

export const wording = hosted
  ? {
      service: 'the service',
      Service: 'The service',
    }
  : {
      service: 'the local service',
      Service: 'The local service',
    };
