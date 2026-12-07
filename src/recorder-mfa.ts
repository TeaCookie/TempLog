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

export function createRecorderMfaEnrollment(adapter: RecorderMfaAdapter) {
  let session: RecorderMfaSession | undefined;
  let verificationId: string | undefined;

  async function cancel(): Promise<void> {
    const activeSession = session;
    session = undefined;
    verificationId = undefined;
    await activeSession?.close();
  }

  async function sendSms(phoneNumber: string): Promise<RecorderMfaStep> {
    if (!session) throw new Error('Start recorder enrollment before requesting an SMS code.');
    if (!await session.isEmailVerified()) {
      await session.sendEmailVerification();
      throw new Error('Verify the recorder email address. A new verification email has been sent.');
    }
    verificationId = await session.sendSmsCode(phoneNumber);
    return 'sms-sent';
  }

  return {
    async begin(email: string, password: string, phoneNumber: string): Promise<RecorderMfaStep> {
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
