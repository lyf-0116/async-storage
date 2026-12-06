enum AsyncStorageErrorType {
  /**
   * Related to RN Native module itself, ex. not initialized or null at app boot
   */
  NativeModuleError = "NativeModuleError",

  /**
   * Related to web storage (indexedDB)
   * https://developer.mozilla.org/en-US/docs/Web/API/IDBRequest/error
   */
  WebStorageError = "WebStorageError",

  /**
   * Error thrown from Sqlite itself
   * https://www.sqlite.org/rescode.html
   */
  SqliteStorageError = "SqliteStorageError",

  /**
   * Other errors related to Native Shared Storage or Legacy Storage exception.
   * ex. Storage could not be initialized or wrongly formatted output is generated
   */
  OtherStorageError = "OtherStorageError",

  /**
   * Write was dropped before touching the database, because a `clear` that was
   * enqueued ahead of it completed first. None of the entries were written.
   */
  WriteDroppedError = "WriteDroppedError",

  /**
   * Batch write failed partway through. `persistedKeys` on the error lists the
   * keys that actually landed in storage, read back before the error was thrown.
   */
  PartialWriteError = "PartialWriteError",

  /**
   * Catch-all case, where we can't really tell what went wrong
   */
  UnknownError = "UnknownError",
}

export class AsyncStorageError extends Error {
  private constructor(
    public errorMessage: string,
    public type: AsyncStorageErrorType,
    public persistedKeys?: string[]
  ) {
    super(errorMessage);
    this.name = this.constructor.name;
  }

  static nativeError(e: unknown): AsyncStorageError {
    // do not override own error
    if (e instanceof AsyncStorageError) {
      return e;
    }

    const error = getNativeError(e);
    if (!error) {
      return new AsyncStorageError(
        (e as { message?: string })?.message ?? `Unknown error ${e}`,
        AsyncStorageErrorType.UnknownError
      );
    }

    let errorType: AsyncStorageErrorType = AsyncStorageErrorType.UnknownError;

    switch (error.type) {
      case "SqliteException":
        errorType = AsyncStorageErrorType.SqliteStorageError;
        break;
      case "WriteDroppedException":
        errorType = AsyncStorageErrorType.WriteDroppedError;
        break;
      case "PartialWriteException":
        errorType = AsyncStorageErrorType.PartialWriteError;
        break;
      case "OtherException":
      case "LegacyStorageException":
        errorType = AsyncStorageErrorType.OtherStorageError;
        break;
    }

    return new AsyncStorageError(error.message, errorType, error.persistedKeys);
  }

  static jsError(
    error: string,
    type: AsyncStorageErrorType
  ): AsyncStorageError {
    return new AsyncStorageError(error, type);
  }

  static Type = AsyncStorageErrorType;
}

// Native module reject promises with special code
function isNativeError(e: unknown): e is PotentialNativeError {
  if (e === null || typeof e !== "object") {
    return false;
  }

  const err = e as Record<string, string>;
  return !!err.message && err?.code === "AsyncStorageError";
}

function getNativeError(e: unknown): AsyncStorageNativeError | null {
  if (!isNativeError(e)) {
    return null;
  }

  const errorType = e.userInfo ? e.userInfo["type"] : null;

  switch (errorType) {
    case "SqliteException": {
      return {
        type: "SqliteException",
        message: e.message,
      };
    }
    case "OtherException": {
      return {
        type: "OtherException",
        message: e.message,
      };
    }
    case "LegacyStorageException": {
      return {
        type: "LegacyStorageException",
        message: e.message,
      };
    }
    case "WriteDroppedException": {
      return {
        type: "WriteDroppedException",
        message: e.message,
      };
    }
    case "PartialWriteException": {
      const persistedKeys = e.userInfo?.["persistedKeys"];
      return {
        type: "PartialWriteException",
        message: e.message,
        persistedKeys: Array.isArray(persistedKeys)
          ? persistedKeys.map(String)
          : [],
      };
    }
  }

  return null;
}

type AsyncStorageNativeError = {
  message: string;
  type:
    | "SqliteException"
    | "OtherException"
    | "LegacyStorageException"
    | "WriteDroppedException"
    | "PartialWriteException";
  persistedKeys?: string[];
};

type PotentialNativeError = {
  message: string;
  code: "AsyncStorageError";
  userInfo: Record<string, unknown> | null;
};
