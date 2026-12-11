---------------------------- MODULE Stream ----------------------------
\* One utterance of streaming ASR (#169): the page (page.html, post/postLast/streamDrop), the server
\* (voice.mjs, piece()) and the state of the ASR backend (backends.md, streaming contract).
\* The page sends pieces, then the last piece (end) or a cancel. The network can reorder what is in flight.
\* The server runs the messages of the utterance one at a time (Run), and the backend can lose its state
\* at any time (Timeout: the idle drop, or a restart). Two guards are constants:
\*   PageSerial  the page sends a message only after the server answered the one before (await).
\*   CheckCount  /finish answers the number of pieces that it holds; a short count falls back to the WAV.
\* Stream.cfg sets both as the code does. test-stream-model.sh also checks that the model fails with either
\* one off: without PageSerial an end that overtakes a piece falls back with no need; without CheckCount a
\* lost state gives a text with words missing. A TLA+ spike for #169 found that parallel requests need three more rules: sequence
\* numbers to reorder, a finish that waits for all pieces, and a closed marker against a late piece.
\* Out of scope: two utterances or two pages, a message lost on the network, a crash of the server, time.
EXTENDS Naturals, Sequences
CONSTANTS MaxP, PageSerial, CheckCount
VARIABLES page, sent, net, q, bexists, bstate, result, final, events, lost, closed
vars == <<page, sent, net, q, bexists, bstate, result, final, events, lost, closed>>

Init == page = "rec" /\ sent = 0 /\ net = {} /\ q = <<>> /\ bexists = FALSE /\ bstate = <<>>
        /\ result = "none" /\ final = <<>> /\ events = <<>> /\ lost = FALSE /\ closed = FALSE

Msg(t, n) == [t |-> t, n |-> n]
Free == PageSerial => (net = {} /\ q = <<>>)   \* the POST returns after the server ran the message
PageSend == page = "rec" /\ sent < MaxP /\ Free /\ sent' = sent + 1 /\ net' = net \cup {Msg("piece", sent + 1)}
            /\ UNCHANGED <<page, q, bexists, bstate, result, final, events, lost, closed>>
PageEnd == page = "rec" /\ sent >= 1 /\ Free /\ page' = "ended" /\ net' = net \cup {Msg("end", sent)}
           /\ UNCHANGED <<sent, q, bexists, bstate, result, final, events, lost, closed>>
PageCancel == page = "rec" /\ Free /\ page' = "cancelled" /\ net' = net \cup {Msg("cancel", 0)}
              /\ UNCHANGED <<sent, q, bexists, bstate, result, final, events, lost, closed>>

Recv == \E m \in net : net' = net \ {m} /\ q' = Append(q, m)
        /\ UNCHANGED <<page, sent, bexists, bstate, result, final, events, lost, closed>>

\* Run the head of the queue: one backend call, and its answer, in one step.
Run == q # <<>> /\ q' = Tail(q) /\ LET m == Head(q) IN
  \/ /\ m.t = "piece" /\ ~closed
     /\ bexists' = TRUE /\ bstate' = (IF bexists THEN bstate ELSE <<>>) \o <<m.n>> /\ events' = Append(events, "p")
     /\ UNCHANGED <<page, sent, net, result, final, lost, closed>>
  \/ /\ m.t = "end" /\ ~closed
     /\ (IF CheckCount /\ (~bexists \/ Len(bstate) # m.n)
         THEN (result' = "fallback" /\ final' = <<>>)
         ELSE (result' = "stream" /\ final' = (IF bexists THEN bstate ELSE <<>>)))
     /\ events' = Append(events, "f") /\ bexists' = FALSE /\ bstate' = <<>> /\ closed' = TRUE
     /\ UNCHANGED <<page, sent, net, lost>>
  \/ /\ m.t = "cancel" /\ ~closed
     /\ result' = "cancelled" /\ bexists' = FALSE /\ bstate' = <<>> /\ closed' = TRUE
     /\ UNCHANGED <<page, sent, net, final, events, lost>>
  \/ /\ closed   \* a message after the end: dropped
     /\ UNCHANGED <<page, sent, net, bexists, bstate, result, final, events, lost, closed>>

Timeout == bexists /\ bexists' = FALSE /\ bstate' = <<>> /\ lost' = TRUE
           /\ UNCHANGED <<page, sent, net, q, result, final, events, closed>>

Next == PageSend \/ PageEnd \/ PageCancel \/ Recv \/ Run \/ Timeout
Spec == Init /\ [][Next]_vars

Quiet == net = {} /\ q = <<>> /\ page # "rec"
FinalComplete == result = "stream" => final = [i \in 1..sent |-> i]
NoPartialAfterFinal == \A i, j \in 1..Len(events) : (i < j /\ events[i] = "f") => events[j] # "p"
NoFinalAfterCancel == page = "cancelled" => result \in {"none", "cancelled"}
NoLeak == Quiet => ~bexists
NoLost == Quiet /\ page = "ended" => result \in {"stream", "fallback"}
NoNeedlessFallback == Quiet /\ page = "ended" /\ ~lost => result = "stream"
=======================================================================
