import { nationalPhoneDigits } from './phone-number.js';

/**
 * Phone entry for SMS MFA enrollment (#133): a visible fixed `+1`
 * prefix beside a digits-only numeric input. The value held by the
 * parent is national digits (see phone-number.ts); pasted E.164 values
 * fold to national digits on change, and the parent sends the
 * normalized `+1…` value onward.
 */
export function PhoneNumberInput(props: {
  value: string;
  onChange: (nationalDigits: string) => void;
  required?: boolean;
  disabled?: boolean;
}) {
  return (
    <span className="phone-input">
      <span className="phone-prefix" aria-hidden="true">+1</span>
      <input
        autoComplete="tel-national"
        type="tel"
        inputMode="numeric"
        pattern="[0-9]*"
        placeholder="4155550123"
        value={props.value}
        required={props.required}
        disabled={props.disabled}
        onChange={(event) => props.onChange(nationalPhoneDigits(event.target.value))}
      />
    </span>
  );
}
