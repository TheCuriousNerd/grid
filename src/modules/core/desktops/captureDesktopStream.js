// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export async function captureDesktopStream(mediaDevices, shareComputerAudio = false) {
    if (typeof mediaDevices?.getDisplayMedia !== 'function') {
        throw new Error('Screen capture needs the Grid desktop app');
    }
    let stream;
    try {
        stream = await mediaDevices.getDisplayMedia({
            video: {
                frameRate: { ideal: 20, max: 30 },
                width: { ideal: 1280, max: 1920 },
                height: { ideal: 720, max: 1080 }
            },
            // Preserve media audio rather than applying microphone speech filters.
            audio: shareComputerAudio === true ? {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false
            } : false
        });
        if (shareComputerAudio) {
            const audioTracks = stream?.getAudioTracks?.();
            if (!Array.isArray(audioTracks) || !audioTracks.some((track) => track?.readyState === 'live')) {
                throw new Error('The system did not provide a live audio track');
            }
        }
        return stream;
    } catch (error) {
        stream?.getTracks?.().forEach((track) => track.stop());
        if (!shareComputerAudio) throw error;
        throw new Error('Could not start computer audio. Check system recording permissions and your audio output, or turn off Share computer audio and choose the source again.', { cause: error });
    }
}
