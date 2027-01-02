// Facade for the local-files module: the folders the desktop app keeps
// documents in (~/Mike and each project's folder), kept in step with the app.

export {
  startLocalFiles,
  stopLocalFiles,
  syncLocalFiles,
  noteAppChange,
  localFilesRevisions,
  moveMikeFolder,
  relocateProjectFolder,
} from "./localFiles.sync";

export {
  getLocalFolders,
  getDocumentPath,
  getFolderPath,
  getProjectFolder,
  summarizeFolder,
} from "./localFiles.info";

export {
  oneFolderAtATime,
  withholdProjectFolder,
  releaseProjectFolder,
} from "./localFiles.attaching";

export { localFilesEnabled } from "./localFiles.paths";

export { chosenFolder } from "./localFiles.chosen";
