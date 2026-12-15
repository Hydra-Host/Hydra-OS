export class SolPrerequisiteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SolPrerequisiteError';
  }
}
