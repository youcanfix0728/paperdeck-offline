/* global ChromeUtils, Components */
var addon;
var resources;

async function startup({ id, rootURI }) {
  const Services = globalThis.Services || ChromeUtils.importESModule('resource://gre/modules/Services.sys.mjs').Services;
  const { Zotero } = ChromeUtils.importESModule('chrome://zotero/content/zotero.mjs');
  await Zotero.initializationPromise;
  resources = Services.io.getProtocolHandler('resource').QueryInterface(Components.interfaces.nsIResProtocolHandler);
  resources.setSubstitutionWithFlags('paperdeck-reader', Services.io.newURI(rootURI), Components.interfaces.nsIResProtocolHandler.ALLOW_CONTENT_ACCESS);
  const { installReader } = ChromeUtils.importESModule('resource://paperdeck-reader/reader.sys.mjs');
  addon = installReader(Zotero, id);
}

function shutdown(_data, reason) {
  if (reason === 2) return; // APP_SHUTDOWN
  addon?.();
  resources?.setSubstitution('paperdeck-reader', null);
}
