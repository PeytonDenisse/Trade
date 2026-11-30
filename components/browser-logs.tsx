'use client';
import {useEffect} from 'react';
import {installBrowserLogs} from '../lib/browser-logs';
export function BrowserLogs(){useEffect(()=>installBrowserLogs(),[]);return null}
