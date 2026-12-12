// SMS second-factor enrollment flow, shared by recorders and managers (#71).
// The recorder-named exports are kept for compatibility; new code should use
// the generic `SmsMfa*` names / `createSmsMfaEnrollment`.

export type RecorderMfaSession = {
  isEmailVerified(): Promise<boolean>;
  sendEmailVerification(): Promise<void>;
  sendSmsCode(phoneNumber: string): Promise<string>;
  enrollSmsCode(verificationId: string, code: string): Promise<void>;
  close(): Promise<void>;
};

export type RecorderMfaAdapter = {
  signInWithEmailAndPassword(email: string, password: string): Promise<RecorderMfaSession>;
};

export type RecorderMfaStep = 'email-verification-required' | 'sms-sent';

export type SmsMfaSession = RecorderMfaSession;
export type SmsMfaAdapter = RecorderMfaAdapter;
export type SmsMfaStep = RecorderMfaStep;

export function createSmsMfaEnrollment(adapter: SmsMfaAdapter) {
  let session: SmsMfaSession | undefined;
  let verificationId: string | undefined;

  async function cancel(): Promise<void> {
    const activeSession = session;
    session = undefined;
    verificationId = undefined;
    await activeSession?.close();
  }

  async function sendSms(phoneNumber: string): Promise<SmsMfaStep> {
    if (!session) throw new Error('Start SMS enrollment before requesting an SMS code.');
    if (!await session.isEmailVerified()) {
      await session.sendEmailVerification();
      throw new Error('Verify the email address. A new verification email has been sent.');
    }
    verificationId = await session.sendSmsCode(phoneNumber);
    return 'sms-sent';
  }

  return {
    async begin(email: string, password: string, phoneNumber: string): Promise<SmsMfaStep> {
      await cancel();
      session = await adapter.signInWithEmailAndPassword(email, password);
      if (!await session.isEmailVerified()) {
        await session.sendEmailVerification();
        return 'email-verification-required';
      }
      verificationId = await session.sendSmsCode(phoneNumber);
      return 'sms-sent';
    },
    sendSms,
    async complete(code: string): Promise<void> {
      if (!session || !verificationId) throw new Error('Request an SMS verification code before submitting it.');
      await session.enrollSmsCode(verificationId, code);
      await cancel();
    },
    cancel,
  };
}

export const createRecorderMfaEnrollment = createSmsMfaEnrollment;
