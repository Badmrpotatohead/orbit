'use strict';

const { VexaProvider } = require('./vexa-provider.js');
const { RecallProvider } = require('./recall-provider.js');

function createProvider(config = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('Provider configuration is required');
  const provider = config.provider || 'vexa';
  if (provider === 'vexa') return new VexaProvider(config);
  if (provider === 'recall') return new RecallProvider(config);
  throw new TypeError('Unsupported meeting provider');
}

module.exports = { createProvider };
