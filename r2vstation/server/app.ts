import { createRequestHandler } from '@react-router/express';
import express from 'express';
import { RouterContextProvider } from 'react-router';

import { backgroundServicesContext, type BackgroundServices } from '~/context';


export const app = express();

app.use(
    createRequestHandler({
        build: () => import('virtual:react-router/server-build'),
        getLoadContext(_request, response) {
            const context = new RouterContextProvider();
            context.set(backgroundServicesContext, response.locals.backgroundServices as BackgroundServices);
            return context;
        },
    }),
);
