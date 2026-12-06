/* global ChromeUtils, Components, Services, Zotero */
var cleanup;
var resources;

async function startup({ id, rootURI }) {
  await Zotero.initializationPromise;
  resources = Services.io.getProtocolHandler('resource').QueryInterface(Components.interfaces.nsIResProtocolHandler);
  resources.setSubstitution('paperdeck-export', Services.io.newURI(rootURI));
  const { installExportMenu } = ChromeUtils.importESModule('resource://paperdeck-export/export.sys.mjs');
  cleanup = installExportMenu(Zotero, Services, id);
}

function shutdown(_data, reason) {
  if (reason === 2) return;
  cleanup?.();
  resources?.setSubstitution('paperdeck-export', null);
}
