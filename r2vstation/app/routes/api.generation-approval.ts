import { operationsAction } from '~/.server/route-handlers';

import type { ActionFunctionArgs } from 'react-router';

/** 通信断後も同じ ID で送信できる生成承認を受け付ける。
 * @param args action の引数
 * @returns 承認結果
 */
export async function action(args: ActionFunctionArgs): Promise<Response> {
    const result = await operationsAction(args, true);
    return result instanceof Response ? result : Response.json(result);
}
