export class CurtinServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CurtinServiceError';
  }
}

export class StorageConfigError extends CurtinServiceError {
  constructor(message: string) {
    super(message);
    this.name = 'StorageConfigError';
  }
}

export class StorageLayoutError extends CurtinServiceError {
  constructor(message: string) {
    super(message);
    this.name = 'StorageLayoutError';
  }
}
