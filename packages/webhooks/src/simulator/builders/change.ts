import { type Builders, envelope, numericTime } from './context.js';

/**
 * `change.unknown`: a change of a field Myna does not type. The default is a
 * `flows` change reporting that a flow was published; with another `field`, the
 * value defaults to `{}`.
 */
export const changeBuilders: Builders<'change.unknown'> = {
  'change.unknown': (context, input) => {
    const field = input.field ?? 'flows';
    const value =
      'value' in input && input.value !== undefined
        ? input.value
        : field === 'flows'
          ? {
              event: 'FLOW_STATUS_CHANGE',
              message: 'Flow Order form changed status from DRAFT to PUBLISHED',
              flow_id: '700000000000001',
              old_status: 'DRAFT',
              new_status: 'PUBLISHED',
            }
          : {};
    return envelope(context, field, value, numericTime(input.time, context));
  },
};
