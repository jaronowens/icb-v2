I want for the front end to support **Apps**, which in this context means a pre-defined script or program that accepts media (primarily through collections) and runs in the front-end, but is able to connect to the API to save or modify relevant user data.
Apps have **inputs**, which are requirements in order to run the app. Each app has different requirements, which will be specified via app. Some of these will require API calls; others will be set and tracked locally.
Apps are intended to be modular, i.e. the user can install or remove apps in their client based on their preferences and what features they like.
### Example App: Session
Generates a slideshow of given media nodes. A rudimentary implementation example can be viewed in the old `image-collection` frontend [here](../../../image-collection/src/pages/random-session.js).
#### Inputs
Media - A list of media nodes, either as a collection, or a call to `GET /media` with or without query parameters.
Randomize?: (boolean, determines whether or not the media is shown in random order)
Time Limit: A time for the session to end, in seconds. Accepts either one value as a hard time limit, or two values as a lower and upper bound, in which the time limit should be chosen randomly.
Blurbs: A optional list of strings in .txt format, one string per line. Each blurb has a pre-defined parameter that defines when it can be shown. If no blurbs are selected, then the app has a default set that it uses.

Example Blurbs:
"At least one minute has elapsed!", at-least 60
"75 seconds!", exactly 70
"We're between minutes three and four", at-least 180, at-most 240
"Thirty seconds left!", before-end 30
"Oh, you liked that one!", on-favorite(0.5) //50% chance of showing up

*NOTE: It's clear while I was writing out examples that Blurbs needs to be its own feature. Actual implementation details of Blurbs can be considered out of scope for right now, but I'm listing it as a user-data consideration.*
#### Session Progress
Once a session begins, each slide is shown full-size for a specified amount of time, after which it moves on to the next one in the list.
The user is shown a small control UI during this. The UI allows them to return to the previous media node, skip to the next one, "like" a media node (which adds it to a list), or click "finish", which skips to the end of the session (as if the timer expired).
During the session, blurbs are displayed if/when their display conditions are met.
Once a session finishes (either through timeout or user clicking "finish"), transition to the end screen. On this page, show a grid of all the media the user "liked" during the session. Add UI elements on this page that allows the user to save this as a collection, select media nodes as favorites (which updates user data in the API for the media), add tags to media, or set/change the user score for the image.

### User Data

Global:
`rating`: the user's rating for the media
`favorite`: boolean, marks the media as a favorite

Specific to the Session App:
`session.viewed`: how many times this media was shown in a session
`session.liked`: how many times the media was "liked" during a session

Open question: Should custom Blurbs be stored externally, as this exploration outlines, or internally as user data?