export type GarminErrorCode =
  | "AUTH"
  | "MFA"
  | "NETWORK"
  | "UNCERTAIN"
  | "REJECTED"
  | "RATE_LIMIT"
  | "VAULT";

/** Only fixed, public messages enter this error: never include upstream bodies. */
export class GarminError extends Error {
  readonly uncertain: boolean;
  readonly definite: boolean;
  /** Sign-in, network or quota: no file is at fault and every upload is affected. */
  readonly account: boolean;
  constructor(readonly code: GarminErrorCode, message: string) {
    super(message);
    this.name = "GarminError";
    this.uncertain = code === "UNCERTAIN";
    this.definite = !this.uncertain;
    this.account = ["AUTH", "NETWORK", "RATE_LIMIT", "VAULT"].includes(code);
  }
}
