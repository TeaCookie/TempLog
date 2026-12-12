## 10. Required lifecycle states and acknowledgements

> Part of the TempLog encrypted hourly session lifecycle specification. Index: [README.md](README.md)


The implementation must distinguish the following concepts rather than
collapsing them into a single status:

  -----------------------------------------------------------------------
  Concept                             Meaning
  ----------------------------------- -----------------------------------
  Draft                               The recording window is open; the
                                      recorder may continue entering
                                      readings.

  Finalized                           The recording window is closed by
                                      Finish or the server deadline.

  Draft synchronization               One or more encrypted draft
                                      snapshots have been accepted by the
                                      server. This does not permit local
                                      deletion.

  Synchronization pending             Some valid local data has not yet
                                      been durably acknowledged by the
                                      server. This may remain true after
                                      finalization.

  Fully synchronized                  All valid readings for the session
                                      have been durably accepted by the
                                      server.

  Finalization acknowledged           The server has confirmed
                                      finalization. Local deletion is
                                      permitted only when all valid
                                      readings are also fully
                                      synchronized.
  -----------------------------------------------------------------------

The server/API and client persistence model must support independent
finalization and synchronization progress. A finalized session may still
have synchronization pending.

------------------------------------------------------------------------

