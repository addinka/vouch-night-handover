const { onRequest } = require('firebase-functions/v2/https');
const { createApp } = require('./dist/app');

const app = createApp();

exports.vouchHandoverApi = onRequest(
  {
    region: 'asia-southeast1',
    memory: '256MiB',
    timeoutSeconds: 30,
    maxInstances: 10,
  },
  app
);
