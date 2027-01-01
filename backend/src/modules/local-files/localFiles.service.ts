// Facade for the local-files module: the folders the desktop app keeps
// documents in (~/Mike and each project's folder), kept in step with the app.

export {
  startLocalFiles,
  stopLocalFiles,
  syncLocalFiles,
  noteAppChange,
  localFilesRevisions,
  moveMikeFolder,
} from "./localFiles.sync";

export {
  getLocalFolders,
  getDocumentPath,
  getFolderPath,
  getProjectFolder,
} from "./localFiles.info";

export { localFilesEnabled } from "./localFiles.paths";

export { chosenFolder } from "./localFiles.chosen";
