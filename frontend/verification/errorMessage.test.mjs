import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getErrorMessage } from '../src/utils/errorMessage.ts';

test('extracts exact error.message from standard API error payloads', () => {
  const err = {
    response: {
      status: 404,
      data: {
        success: false,
        error: { message: 'Incorrect exam code. Please check the 4-digit code from your teacher and try again.' },
      },
    },
  };
  assert.equal(
    getErrorMessage(err, 'Fallback'),
    'Incorrect exam code. Please check the 4-digit code from your teacher and try again.',
  );
});

test('formats specific Zod field issues when server sends generic invalid request data', () => {
  const err = {
    response: {
      status: 400,
      data: {
        success: false,
        error: {
          message: 'Invalid request data',
          fields: [
            { field: 'courseCode', message: 'Must be 6 characters' },
          ],
        },
      },
    },
  };
  assert.equal(getErrorMessage(err, 'Fallback'), 'Course Code: Must be 6 characters');
});

test('never returns [object Object] when data.error is an object without message', () => {
  const err = {
    response: {
      status: 400,
      data: {
        error: { code: 'SOME_CODE' },
      },
    },
  };
  assert.equal(getErrorMessage(err, 'Could not complete request.'), 'Could not complete request.');
});

test('returns friendly connectivity messages for timeouts and unreachable servers', () => {
  assert.match(
    getErrorMessage({ code: 'ECONNABORTED' }, 'Fallback'),
    /timed out/i,
  );
  assert.match(
    getErrorMessage({ isAxiosError: true, message: 'Network Error' }, 'Fallback'),
    /unable to reach the server/i,
  );
});

test('uses safe fallback on HTTP 500 without a specific message', () => {
  const err = {
    response: { status: 500, data: {} },
    message: 'Request failed with status code 500',
  };
  assert.equal(getErrorMessage(err, 'Safe fallback message.'), 'Safe fallback message.');
});
