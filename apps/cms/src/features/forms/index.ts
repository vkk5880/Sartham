/** Server barrel. The client island is deliberately absent: client code imports `@/features/forms/client`. */
export { createCmsFormsPlugin, mapPayloadFormToDefinition, validateFormFieldNamesHook } from './plugin';
export { isHoneypotTriggered, stripHoneypotFields, HONEYPOT_FIELD_NAMES, HONEYPOT_VISUALLY_HIDDEN_STYLE } from './honeypot';
export { verifyFormCsrfOrigin } from './csrf';
export {
  buildFormZodSchema,
  checkFormRateLimit,
  computeSubmissionDigest,
  formatFormZodErrors,
  normalizeSubmissionValues,
  processFormSubmission,
  sanitizeConfirmationRedirectUrl,
} from './submissions';
export { dispatchFormNotifications, registerFormEmailSender, resetFormEmailSender } from './emailNotifier';
