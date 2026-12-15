export interface TftpServerLike {
  startServer(): Promise<void>;
  stopServer(): Promise<void>;
}
