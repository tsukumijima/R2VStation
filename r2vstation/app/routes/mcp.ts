import { handleMcpRequest } from '~/.server/mcp/server';
import { backgroundServicesContext } from '~/context';

import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';

/** MCP の HTTP リクエストを、プロセスが所有する操作層へ渡す。
 * @param args route の引数
 * @returns MCP の応答
 */
export function action({ context, request }: ActionFunctionArgs | LoaderFunctionArgs) {
    return handleMcpRequest(request, context.get(backgroundServicesContext).operations);
}

export const loader = action;
