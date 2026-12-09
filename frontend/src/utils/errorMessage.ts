interface ApiErrorField {
  field?: string;
  message?: string;
}

const formatFieldName = (field?: string): string => {
  if (!field || field === 'body') return '';
  const leaf = field.split('.').pop() || field;
  return leaf
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/^\w/, (c) => c.toUpperCase());
};

/**
 * Extracts the most specific, human-readable error message from an Axios/fetch
 * error or thrown Error so popups and alerts never display "[object Object]"
 * or unhelpful generic messages when the server provided an exact reason.
 */
export function getErrorMessage(error: unknown, fallback: string): string {
  const err = error as any;
  const data = err?.response?.data;
  const status: number | undefined = err?.response?.status;

  const fields: ApiErrorField[] | undefined = Array.isArray(data?.error?.fields)
    ? data.error.fields
    : Array.isArray(data?.fields)
      ? data.fields
      : undefined;

  const nestedMessage = typeof data?.error?.message === 'string' ? data.error.message.trim() : '';
  const topMessage = typeof data?.message === 'string' ? data.message.trim() : '';
  const stringError = typeof data?.error === 'string' ? data.error.trim() : '';

  if (fields && fields.length > 0 && (!nestedMessage || nestedMessage.toLowerCase() === 'invalid request data')) {
    const formatted = fields
      .slice(0, 2)
      .map((item) => {
        const msg = typeof item?.message === 'string' ? item.message.trim() : '';
        if (!msg) return '';
        const label = formatFieldName(item?.field);
        if (!label || msg.toLowerCase().includes(label.toLowerCase())) return msg;
        return `${label}: ${msg}`;
      })
      .filter(Boolean)
      .join('; ');
    if (formatted) return formatted;
  }

  if (nestedMessage) return nestedMessage;
  if (topMessage) return topMessage;
  if (stringError) return stringError;

  if (err?.code === 'ECONNABORTED') {
    return 'Request timed out. Please check your internet connection and try again.';
  }

  if (err?.isAxiosError && !err?.response) {
    return 'Unable to reach the server. Please check your internet connection and try again.';
  }

  if (status === 401) return 'Your session has expired or credentials are incorrect. Please try again.';
  if (status === 403) return 'You do not have permission to perform this action.';
  if (status === 404) return 'The requested item was not found. Please check your input and try again.';
  if (status === 429) return 'Too many requests. Please wait a moment and try again.';
  if (status && status >= 500) return fallback;

  const rawMessage = typeof err?.message === 'string' ? err.message.trim() : '';
  if (rawMessage && !/^Request failed with status code \d+$/i.test(rawMessage) && rawMessage !== 'Network Error') {
    return rawMessage;
  }

  return fallback;
}
