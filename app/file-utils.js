// Copyright 2018-2025 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Framework-agnostic helpers for collecting dropped/selected files, including
// recursive directory expansion via the webkitGetAsEntry API. Ported from the
// original explorer.js UploadController helpers.

function readEntriesPromise(directoryReader) {
    return new Promise((resolve, reject) => {
        directoryReader.readEntries(resolve, reject);
    });
}

async function readAllDirectoryEntries(directoryReader) {
    const entries = [];
    let batch = await readEntriesPromise(directoryReader);
    while (batch.length > 0) {
        entries.push(...batch);
        // eslint-disable-next-line no-await-in-loop
        batch = await readEntriesPromise(directoryReader);
    }
    return entries;
}

function filePromise(fileEntry) {
    return new Promise((resolve, reject) => {
        fileEntry.file(resolve, reject);
    });
}

async function getAllFileEntries(dataTransferItemList) {
    const fileEntries = [];
    const queue = [];
    for (let i = 0; i < dataTransferItemList.length; i++) {
        const item = dataTransferItemList[i];
        queue.push(typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : item.getAsEntry());
    }
    while (queue.length > 0) {
        const entry = queue.shift();
        if (!entry) continue;
        if (entry.isFile) {
            // eslint-disable-next-line no-await-in-loop
            const file = await filePromise(entry);
            file.fullPath = entry.fullPath.substring(1);
            fileEntries.push(file);
        } else if (entry.isDirectory) {
            // eslint-disable-next-line no-await-in-loop
            queue.push(...await readAllDirectoryEntries(entry.createReader()));
        }
    }
    return fileEntries;
}

// Collect a flat list of File objects from a DataTransfer (drag/drop),
// expanding directories when the browser supports it.
export async function getFilesFromDataTransfer(dataTransfer) {
    if (dataTransfer.items && dataTransfer.items.length > 0) {
        const first = dataTransfer.items[0];
        if (typeof first.webkitGetAsEntry === 'function' || typeof first.getAsEntry === 'function') {
            return getAllFileEntries(dataTransfer.items);
        }
        return Array.from(dataTransfer.files);
    }
    return [];
}
