/** Kegagalan yang pesannya ditulis panel, bukan server. */
export class ActionProblem extends Error {
  /** Hasilnya belum diketahui: server mungkin tetap mengerjakannya. */
  readonly unsure: boolean;
  /** Daftar proses menjelaskan lebih lanjut. */
  readonly jobs: boolean;
  constructor(message: string, { unsure = false, jobs = false } = {}) {
    super(message);
    this.unsure = unsure;
    this.jobs = jobs;
  }
}
