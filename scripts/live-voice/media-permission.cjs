exports.allowMicrophone = ({enabled, ownUrl, url, mainFrame, permission, mediaTypes}) =>
  enabled === true && url === ownUrl && mainFrame === true && permission === 'media' &&
  Array.isArray(mediaTypes) && mediaTypes.length === 1 && mediaTypes[0] === 'audio';
