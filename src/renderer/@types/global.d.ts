import { WindowsEventArguments } from "~shared/types";
import Store from "../store-ipc/store";
import { StoreSchema, MemoryStoreSchema } from "~shared/store/schema";
import MemoryStore from "../store-ipc/memory-store";

declare global {
  interface Window {
    // Youtubify UI bridge to the hidden YouTube Music engine (main window only)
    ytf: {
      getConfig(): Promise<{ youtubifyUi: boolean }>;
      // Raw JSON text of the response (parsed by the caller: cheaper than cloning big objects over IPC)
      innertube(endpoint: string, body: unknown): Promise<string>;
      command(command: string, value?: unknown): void;
      getPlayerState(): Promise<unknown>;
      onPlayerState(callback: (state: unknown) => void): () => void;
      queueAdd(target: { videoId?: string; playlistId?: string; next?: boolean }): Promise<boolean>;
      // remove/move: false when the queue changed meanwhile; clear: number of songs removed;
      // details: the song's linked byline runs (artists, album) as innertube JSON
      queueEdit(edit: { op: "remove" | "move" | "clear" | "details"; index?: number; to?: number; videoId?: string }): Promise<unknown>;
      // Plays videoIds[0] (kept if already playing) with the rest after it in this exact order;
      // resolves to the number of songs queued
      trueShuffle(target: { videoIds: string[] }): Promise<number>;
      getSession(): Promise<{ loggedIn: boolean; name?: string; handle?: string; avatar?: string; channelId?: string } | null>;
      signIn(): void;
      closeYtmView(): void;
      signOut(): void;
      // https Google/YouTube pages only (checked in main)
      openExternal(url: string): void;
      getAppVersion(): Promise<string>;
      quit(): void;
      restart(): void;
      setVibeRole(role: "host" | "guest" | null): void;
      onYtmVisible(callback: (visible: boolean) => void): void;
      onSessionChanged(callback: () => void): void;
      onVibeInvite(callback: (code: string) => void): () => void;
      onVibeRemoteControl(callback: (command: string, value?: unknown) => void): () => void;
    };
    ytmd: {
      // Settings specific
      isDarwin: boolean;
      isLinux: boolean;
      isWindows: boolean;
      store: Store<StoreSchema>;
      memoryStore: MemoryStore<MemoryStoreSchema>;
      safeStorage: {
        decryptString(value: string): string;
        encryptString(value: string): Buffer;
      };
      openSettingsWindow(): void;
      restartApplication(): void;
      restartApplicationForUpdate(): void;
      getTrueFilePath(file: File): string;

      // Companion Authorization specific
      sendResult(authorized: boolean);
      getAppName(): string;
      getCode(): string;

      // Main window specific
      switchFocus(context: "main" | "ytm"): void;

      // YTM view specific
      ytmViewNavigateDefault(): void;
      ytmViewRecreate(): void;

      // Window control
      minimizeWindow(): void;
      maximizeWindow(): void;
      restoreWindow(): void;
      closeWindow(): void;
      handleWindowEvents(callback: (event: Electron.IpcRendererEvent, args: WindowsEventArguments) => void);
      requestWindowState(): void;

      // App specific
      getAppVersion(): Promise<string>;
      checkForUpdates(): void;
      handleCheckingForUpdate(callback: (event: Electron.IpcRendererEvent) => void);
      handleUpdateAvailable(callback: (event: Electron.IpcRendererEvent) => void);
      handleUpdateNotAvailable(callback: (event: Electron.IpcRendererEvent) => void);
      handleUpdateDownloaded(callback: (event: Electron.IpcRendererEvent) => void);
      isAppUpdateAvailable(): Promise<boolean>;
      isAppUpdateDownloaded(): Promise<boolean>;
    };
  }

  // Fixes the navigator type to include windowControlsOverlay
  interface Navigator {
    windowControlsOverlay: {
      visible: boolean;
      addEventListener(event: "geometrychange", listener: (event: { visible: boolean }) => void);
    };
  }
}
