'use strict';

// Composition root attaching V2 Research Engine (CorpusDB + SessionManager + ResearchRouter + MediaExtractor)
// onto an existing MediaHub instance without creating circular requires.

const { CorpusDB } = require('./corpus-db');
const { SessionManager } = require('./session-manager');
const { ResearchRouter } = require('./router');
const { MediaExtractor } = require('./media-extractor');
const { ConstellationBridge } = require('./constellation-bridge');

function getResearchEngine(hub, options = {}) {
  if (!hub) throw new Error('getResearchEngine requires a MediaHub instance');
  if (hub._researchEngine) return hub._researchEngine;
  if (!hub.corpus) {
    hub.corpus = new CorpusDB({ sessionHome: hub.sessionHome });
  }
  const bridge = options.bridge || hub.constellation || new ConstellationBridge({
    enabled: options.enableConstellationBridge,
    localNotifier: options.localNotifier,
  });
  const sessions = new SessionManager(hub.corpus);
  const router = new ResearchRouter(hub, { corpus: hub.corpus, sessions, bridge });
  const mediaExtractor = new MediaExtractor(hub, { corpus: hub.corpus, sessions });
  hub._researchEngine = { corpus: hub.corpus, sessions, router, mediaExtractor, bridge };
  return hub._researchEngine;
}

module.exports = { getResearchEngine };
