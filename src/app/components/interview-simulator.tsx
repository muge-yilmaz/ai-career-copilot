"use client";

import React, { useState, useRef, useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "@/components/ui/toast";
import { notifyApiError } from "@/lib/notify-api-error";
import { invalidateDashboard } from "@/lib/dashboard-query";

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
}

interface Evaluation {
  overallScore: number;
  technicalScore: number;
  communicationScore: number;
  strengths: string[];
  improvements: string[];
  feedback: string;
}

interface InterviewSimulatorProps {
  resumeSessionId?: string;
}

function readTranscript(messages: unknown): Message[] {
  if (!Array.isArray(messages)) return [];

  return messages.flatMap((message, index) => {
    if (!message || typeof message !== "object") return [];
    const record = message as Record<string, unknown>;
    const role =
      record.role === "user" || record.role === "assistant"
        ? record.role
        : null;
    const content = typeof record.content === "string" ? record.content : "";
    const id =
      typeof record.id === "string" &&
      record.id.length > 0 &&
      record.id.length <= 128
        ? record.id
        : `restored-${index}`;
    if (!role || !content.trim()) return [];
    return [{ id, role, content }];
  });
}

export function InterviewSimulator({
  resumeSessionId,
}: InterviewSimulatorProps) {
  const queryClient = useQueryClient();
  const [roleTitle, setRoleTitle] = useState("");
  const [isStarted, setIsStarted] = useState(false);
  const [input, setInput] = useState("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isEvaluating, setIsEvaluating] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(
    resumeSessionId ?? null,
  );
  const [isCompleted, setIsCompleted] = useState(false);
  const [evaluation, setEvaluation] = useState<Evaluation | null>(null);
  const [isResuming, setIsResuming] = useState(Boolean(resumeSessionId));
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [resumed, setResumed] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const recognitionRef = useRef<any>(null);
  const transcriptRef = useRef("");
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const speakTimeoutRef = useRef<number | null>(null);
  const keepAliveRef = useRef<number | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  useEffect(() => {
    scrollToBottom();
  }, [messages]);

  useEffect(() => {
    if (!resumeSessionId) return;

    let cancelled = false;

    async function loadSession() {
      try {
        const res = await fetch(
          `/api/interview?sessionId=${encodeURIComponent(resumeSessionId ?? "")}`,
        );
        if (!res.ok) {
          const text = await notifyApiError(res);
          throw new Error(text);
        }
        const data = await res.json().catch(() => null);
        if (cancelled) return;

        setRoleTitle(typeof data?.roleTitle === "string" ? data.roleTitle : "");
        setSessionId(
          typeof data?.id === "string" ? data.id : (resumeSessionId ?? null),
        );
        setMessages(readTranscript(data?.messages));
        setIsStarted(true);
        setResumed(true);
      } catch (error) {
        if (!cancelled) {
          setResumeError(
            error instanceof Error
              ? error.message
              : "Could not resume this interview.",
          );
        }
      } finally {
        if (!cancelled) setIsResuming(false);
      }
    }

    void loadSession();
    return () => {
      cancelled = true;
    };
  }, [resumeSessionId]);

  const handleStartInterview = (e: React.FormEvent) => {
    e.preventDefault();
    if (!roleTitle.trim()) return;
    setIsStarted(true);
  };

  const handleEndInterview = async () => {
    if (isLoading || isEvaluating) return;

    if (speakTimeoutRef.current !== null) {
      window.clearTimeout(speakTimeoutRef.current);
      speakTimeoutRef.current = null;
    }
    if (keepAliveRef.current !== null) {
      window.clearInterval(keepAliveRef.current);
      keepAliveRef.current = null;
    }

    const currentUtterance = utteranceRef.current;
    if (currentUtterance) {
      currentUtterance.onend = null;
      currentUtterance.onerror = null;
      currentUtterance.onstart = null;
    }
    utteranceRef.current = null;
    window.speechSynthesis.pause();
    window.speechSynthesis.cancel();
    setIsSpeaking(false);

    const recognition = recognitionRef.current;
    if (recognition) {
      recognition.onresult = null;
      recognition.onend = null;
      recognition.onerror = null;
      recognition.stop();
    }
    setIsListening(false);
    setIsEvaluating(true);

    try {
      if (sessionId) {
        const saveRes = await fetch("/api/interview", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId,
            messages,
            isFinished: true,
          }),
        });
        if (!saveRes.ok) {
          await notifyApiError(saveRes);
          return;
        }
        void invalidateDashboard(queryClient);
      }

      const evalRes = await fetch("/api/interview/evaluate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId,
          messages,
          roleTitle,
        }),
      });

      if (!evalRes.ok) {
        await notifyApiError(evalRes);
        return;
      }

      const evalData = await evalRes.json();
      setEvaluation(evalData);
      setIsCompleted(true);
      void invalidateDashboard(queryClient);
    } catch (err) {
      console.error("Failed to evaluate interview:", err);
      toast.add({
        type: "error",
        title: "Request failed",
        description:
          err instanceof Error
            ? err.message
            : "The interview could not be evaluated.",
      });
    } finally {
      setIsEvaluating(false);
    }
  };

  const startListening = () => {
    if (isLoading || isCompleted || isListening) return;

    const SpeechRecognition =
      (window as any).SpeechRecognition ||
      (window as any).webkitSpeechRecognition;

    if (!SpeechRecognition) {
      toast.add({
        type: "error",
        title: "Voice input unavailable",
        description:
          "This browser cannot turn speech into text. Please try Chrome with the latest version. If you are using the text input instead.",
      });
      return;
    }

    const recognition = new SpeechRecognition();
    recognition.lang = "en-US";
    recognition.interimResults = true;
    recognition.continuous = true;

    recognition.onresult = (event: any) => {
      const transcript = Array.from(event.results)
        .map((result: any) => result[0].transcript)
        .join(" ");
      transcriptRef.current = transcript;
      setInput(transcript);
    };

    recognition.onend = () => {
      setIsListening(false);
    };

    recognition.onerror = (event: any) => {
      setIsListening(false);

      if (event.error === "aborted" || event.error === "no-speech") {
        return;
      }

      if (
        event.error === "not-allowed" ||
        event.error === "service-not-allowed"
      ) {
        toast.add({
          type: "error",
          title: "Microphone permission needed",
          description:
            "Allow microphone access in the browser, then press Mic again. You can still type your answer.",
        });
        return;
      }

      toast.add({
        type: "error",
        title: "Could not hear you",
        description:
          "Speech recognition stopped. Press Mic to try again, or type your answer.",
      });
    };

    recognitionRef.current = recognition;
    setIsListening(true);
    transcriptRef.current = "";
    recognition.start();
  };

  const toggleListening = () => {
    if (isSpeaking || isLoading) return;

    if (isListening) {
      recognitionRef.current?.stop();
      return;
    }
    startListening();
  };

  const speakReply = (text: string) => {
    const clean = text.replace(/\[SESSION_ID:.*?\]/, "").trim();
    if (!clean || !window.speechSynthesis) return;

    const previous = utteranceRef.current;
    if (previous) {
      previous.onend = null;
      previous.onerror = null;
      previous.onstart = null;
    }
    utteranceRef.current = null;
    window.speechSynthesis.cancel();

    const utterance = new SpeechSynthesisUtterance(clean);
    utteranceRef.current = utterance;
    utterance.lang = "en-US";

    const finishSpeaking = (shouldListen: boolean) => {
      if (utteranceRef.current !== utterance) return;
      utteranceRef.current = null;
      setIsSpeaking(false);
      if (shouldListen) startListening();
    };

    utterance.onstart = () => setIsSpeaking(true);
    utterance.onend = () => finishSpeaking(true);
    utterance.onerror = () => finishSpeaking(false);
    setIsSpeaking(true);

    speakTimeoutRef.current = window.setTimeout(() => {
      if (utteranceRef.current !== utterance) return;
      window.speechSynthesis.speak(utterance);
      keepAliveRef.current = window.setInterval(() => {
        if (
          utteranceRef.current !== utterance ||
          !window.speechSynthesis.speaking
        ) {
          if (keepAliveRef.current !== null) {
            window.clearInterval(keepAliveRef.current);
            keepAliveRef.current = null;
          }
          return;
        }
        window.speechSynthesis.pause();
        window.speechSynthesis.resume();
      }, 10000);
    }, 50);
  };

  const sendMessage = async (text: string) => {
    if (!text.trim() || isLoading || isCompleted) return;

    const userText = text;
    if (isListening) {
      const recognition = recognitionRef.current;
      if (recognition) {
        recognition.onresult = null;
        recognition.stop();
      }
      setIsListening(false);
    }

    setInput("");

    const userMsg: Message = {
      id: Date.now().toString(),
      role: "user",
      content: userText,
    };

    const updatedMessages = [...messages, userMsg];
    setMessages(updatedMessages);
    setIsLoading(true);

    const assistantMsgId = (Date.now() + 1).toString();
    setMessages((prev) => [
      ...prev,
      { id: assistantMsgId, role: "assistant", content: "" },
    ]);

    try {
      const res = await fetch("/api/interview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: updatedMessages,
          roleTitle,
          sessionId,
        }),
      });

      if (!res.ok) {
        await notifyApiError(res);
        setMessages((prev) => prev.filter((msg) => msg.id !== assistantMsgId));
        return;
      }
      if (!res.body) {
        throw new Error("Failed to get response");
      }

      let spoken = "";
      const reader = res.body.getReader();
      const decoder = new TextDecoder();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        let chunk = decoder.decode(value, { stream: true });

        if (chunk.includes("[SESSION_ID:")) {
          const match = chunk.match(/\[SESSION_ID:(.*?)\]/);
          if (match && match[1]) {
            if (!sessionId) {
              void invalidateDashboard(queryClient);
            }
            setSessionId(match[1]);
            chunk = chunk.replace(/\[SESSION_ID:.*?\]/, "");
          }
        }

        setMessages((prev) =>
          prev.map((msg) =>
            msg.id === assistantMsgId
              ? { ...msg, content: msg.content + chunk }
              : msg,
          ),
        );

        spoken += chunk;
      }
      speakReply(spoken);
    } catch (err) {
      console.error(err);
      const message =
        err instanceof Error ? err.message : "Failed to get response from AI.";
      toast.add({
        type: "error",
        title: "Request failed",
        description: message,
      });
      setMessages((prev) =>
        prev.filter(
          (msg) => msg.id !== assistantMsgId || msg.content.trim().length > 0,
        ),
      );
    } finally {
      setIsLoading(false);
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    void sendMessage(input);
  };

  return (
    <div className="w-full max-w-2xl mx-auto p-4 sm:p-6 border rounded-xl bg-card shadow-sm space-y-4 sm:space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:justify-between sm:items-center border-b pb-4">
        <h2 className="text-lg sm:text-xl font-bold">
          AI Online Interview Simulator
        </h2>
        {isStarted && !isCompleted && (
          <button
            onClick={handleEndInterview}
            disabled={isLoading || isEvaluating || messages.length === 0}
            className="w-full sm:w-auto min-h-10 py-2 px-3 bg-destructive text-destructive-foreground text-xs font-medium rounded-md hover:opacity-90 disabled:opacity-50"
          >
            {isEvaluating ? "Analyzing Performance..." : "End Interview"}
          </button>
        )}
      </div>

      {isResuming ? (
        <div className="py-10 text-center space-y-2">
          <div className="inline-block animate-spin rounded-full h-6 w-6 border-b-2 border-primary"></div>
          <p className="text-sm text-muted-foreground">
            Loading your interview...
          </p>
        </div>
      ) : !isStarted ? (
        <form onSubmit={handleStartInterview} className="space-y-4">
          {resumeError && (
            <p className="text-xs text-destructive">{resumeError}</p>
          )}
          <div className="space-y-2">
            <label className="text-sm font-medium">
              Target Position for Interview
            </label>
            <input
              type="text"
              placeholder="e.g., React Developer, Data Scientist..."
              value={roleTitle}
              onChange={(e) => setRoleTitle(e.target.value)}
              className="w-full min-h-11 p-2.5 text-base sm:text-sm border rounded-md bg-background"
              required
            />
          </div>
          <button
            type="submit"
            className="w-full min-h-11 py-2.5 px-4 bg-primary text-primary-foreground text-sm font-medium rounded-md hover:opacity-90"
          >
            Start Interview
          </button>
        </form>
      ) : (
        <div className="space-y-4">
          <div className="h-[min(52dvh,420px)] min-h-[260px] sm:h-[350px] overflow-y-auto border p-3 sm:p-4 rounded-md space-y-4 bg-muted/20">
            {resumed && (
              <p className="text-xs text-muted-foreground text-center">
                Continuing your {roleTitle} interview.
              </p>
            )}
            {messages.length === 0 && (
              <p className="text-xs text-muted-foreground text-center italic">
                {resumed
                  ? "No earlier messages were saved for this session. Type below to pick the conversation back up."
                  : `The interviewer for "${roleTitle}" is ready. Type "Hello" below to begin.`}
              </p>
            )}

            {messages.map((m) => {
              const isUser = m.role === "user";
              const senderName = isUser ? "You" : `Interviewer (${roleTitle})`;

              return (
                <div
                  key={m.id}
                  className={`flex flex-col ${isUser ? "items-end" : "items-start"}`}
                >
                  <span className="text-[10px] text-muted-foreground mb-1">
                    {senderName}
                  </span>
                  <div
                    className={`p-3 rounded-lg text-sm leading-relaxed max-w-[90%] sm:max-w-[85%] break-words whitespace-pre-wrap ${
                      isUser
                        ? "bg-primary text-primary-foreground"
                        : "bg-card border text-card-foreground shadow-sm"
                    }`}
                  >
                    {m.content || (isLoading && !isUser ? "Thinking..." : "")}
                  </div>
                </div>
              );
            })}
            <div ref={messagesEndRef} />
          </div>

          {isEvaluating ? (
            <div className="p-6 border rounded-lg bg-card text-center space-y-3 shadow-sm">
              <div className="inline-block animate-spin rounded-full h-6 w-6 border-b-2 border-primary"></div>
              <p className="text-sm font-medium text-foreground">
                Analyzing your interview performance...
              </p>
              <p className="text-xs text-muted-foreground">
                Evaluating technical responses, communication clarity, and
                overall fit.
              </p>
            </div>
          ) : isCompleted && evaluation ? (
            <div className="p-5 border rounded-lg bg-card space-y-4 shadow-sm">
              <div className="flex flex-col gap-2 min-[420px]:flex-row min-[420px]:justify-between min-[420px]:items-center border-b pb-3">
                <h3 className="text-base font-bold text-primary">
                  Interview Performance Report
                </h3>
                <span className="self-start text-xs px-2.5 py-1 bg-green-100 text-green-800 rounded-full font-semibold whitespace-nowrap">
                  Overall Score: {evaluation.overallScore}/100
                </span>
              </div>

              <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-3 text-xs">
                <div className="p-3 border rounded bg-muted/30">
                  <span className="text-muted-foreground">
                    Technical Score:
                  </span>
                  <p className="text-sm font-semibold">
                    {evaluation.technicalScore}/100
                  </p>
                </div>
                <div className="p-3 border rounded bg-muted/30">
                  <span className="text-muted-foreground">
                    Communication Score:
                  </span>
                  <p className="text-sm font-semibold">
                    {evaluation.communicationScore}/100
                  </p>
                </div>
              </div>

              <div className="space-y-2 text-xs">
                <div>
                  <strong className="text-green-600">Key Strengths:</strong>
                  <ul className="list-disc pl-4 mt-1 text-muted-foreground space-y-0.5">
                    {evaluation.strengths?.map((str, idx) => (
                      <li key={idx}>{str}</li>
                    ))}
                  </ul>
                </div>

                <div>
                  <strong className="text-amber-600">
                    Areas for Improvement:
                  </strong>
                  <ul className="list-disc pl-4 mt-1 text-muted-foreground space-y-0.5">
                    {evaluation.improvements?.map((imp, idx) => (
                      <li key={idx}>{imp}</li>
                    ))}
                  </ul>
                </div>

                <div className="pt-2 border-t">
                  <strong className="text-foreground">
                    Detailed Feedback:
                  </strong>
                  <p className="mt-1 text-muted-foreground leading-relaxed">
                    {evaluation.feedback}
                  </p>
                </div>
              </div>
            </div>
          ) : isCompleted ? (
            <div className="p-4 border rounded-md bg-muted text-center space-y-2">
              <p className="text-sm font-semibold text-green-600">
                Interview Completed & Saved!
              </p>
            </div>
          ) : (
            <form
              onSubmit={handleSend}
              className="flex flex-col min-[420px]:flex-row gap-2"
            >
              <input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Type your response..."
                className="flex-1 min-w-0 min-h-11 p-2.5 text-base sm:text-sm border rounded-md bg-background"
                disabled={isLoading}
              />
              <button
                type="submit"
                disabled={isLoading || !input.trim()}
                className="min-h-11 shrink-0 py-2 px-4 bg-primary text-primary-foreground text-sm font-medium rounded-md hover:opacity-90 disabled:opacity-50"
              >
                {isLoading ? "Thinking..." : "Send"}
              </button>
              <button
                type="button"
                onClick={toggleListening}
                disabled={isLoading || isSpeaking}
                className="min-h-11 shrink-0 py-2 px-4 border rounded-md text-sm font-medium"
              >
                {isListening ? "Stop" : "Mic"}
              </button>
              {isSpeaking && (
                <button
                  type="button"
                  onClick={() => {
                    const current = utteranceRef.current;
                    if (current) {
                      current.onend = null;
                      current.onerror = null;
                      current.onstart = null;
                    }
                    utteranceRef.current = null;
                    window.speechSynthesis.cancel();
                    setIsSpeaking(false);
                  }}
                  className="min-h-11 shrink-0 py-2 px-4 border rounded-md text-sm font-medium"
                >
                  Stop voice
                </button>
              )}
            </form>
          )}
        </div>
      )}
    </div>
  );
}
